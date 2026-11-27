// ---------------------------------------------------------------------------
// Lo que hace el webhook de Stripe con las cuotas de los jugadores.
//
// Vive aparte del webhook de socios porque son dos mundos distintos: los socios
// se identifican por el correo del cliente de Stripe, y las cuotas por la
// metadata de la suscripción. Mezclarlos en el mismo if terminaría imputando el
// pago de una familia a la ficha de socio de otra persona con el mismo correo.
//
// La regla para saber de quién es un evento: si la suscripción trae
// metadata.inscripciones, es una cuota. Si no, que siga el camino de socios.
//
// CADA COBRO SE ANOTA POR JUGADOR, NO POR FACTURA
//
// Una factura puede llevar a dos hermanos. Los informes del club se leen por
// jugador y por categoría, así que una línea por factura dejaría a la mitad de
// los chicos sin cobros a su nombre. Se crea una fila de `ingresos` por
// inscripción, con el importe que le toca según el catálogo, y si la suma no da
// lo que cobró Stripe se anota la diferencia en una fila aparte marcada para
// revisar: antes que cuadrar a la fuerza, que se vea.
// ---------------------------------------------------------------------------

const {
    temporadaKey,
    importeFinal,
    MESES_DE_CUOTA,
    tramoDeFicha,
    varianteDeFicha,
} = require('./inscripcion');
const { suscripcionDeLaFactura } = require('./stripe-factura');

/**
 * El porqué de un cobro rechazado, en una frase para enseñar en la bandeja.
 *
 * El motivo NO está en la factura: vive en el PaymentIntent (last_payment_error)
 * o en el cargo. Y el salto factura -> payment_intent cambió de sitio entre
 * versiones de la API —igual que `invoice.subscription`—, así que se relee la
 * factura FIJANDO la versión acacia, donde el campo todavía existe, y se expande
 * el pago. Si algo no se puede leer, se devuelve un texto genérico: mejor eso
 * que dejar la bandeja diciendo sólo "cobro fallido" sin decir por qué.
 *
 * Distingue el rechazo de verdad del `requires_action`: un pago que espera a
 * que la familia lo autorice (3-D Secure) NO es un rechazo, y Stripe no lo
 * reintenta solo; hay que pedirle a la familia que entre y lo confirme.
 */
async function motivoDelFallo(stripe, factura) {
    try {
        const inv = await stripe.invoices.retrieve(
            factura.id,
            { expand: ['payment_intent', 'payment_intent.latest_charge'] },
            { apiVersion: '2025-02-24.acacia' }
        );
        const pi = inv && inv.payment_intent;
        if (pi && typeof pi === 'object') {
            if (pi.status === 'requires_action' || pi.status === 'requires_confirmation') {
                return {
                    motivo: 'Falta que la familia autorice el pago (3-D Secure) desde su banco. No es un rechazo: Stripe no lo reintenta solo. Hay que reenviarle el enlace de pago para que lo confirme.',
                    codigo: 'authentication_required',
                };
            }
            const e = pi.last_payment_error;
            if (e && e.message) {
                return {
                    motivo: `Tarjeta rechazada: ${e.message}${e.decline_code ? ` [${e.decline_code}]` : ''}`,
                    codigo: e.decline_code || e.code || null,
                };
            }
            const ch = pi.latest_charge;
            if (ch && typeof ch === 'object' && ch.failure_message) {
                // `outcome.reason` es el codigo DEL BANCO y es el que de verdad
                // dice que paso (card_velocity_exceeded); `failure_code` es el de
                // Stripe y es mas grueso (card_declined vale para veinte motivos).
                const o = ch.outcome || {};
                return {
                    motivo: `Tarjeta rechazada: ${ch.failure_message}${ch.failure_code ? ` [${ch.failure_code}]` : ''}`,
                    codigo: o.reason || ch.failure_code || null,
                };
            }
        }
    } catch (e) {
        console.error('motivoDelFallo:', e && e.message);
    }
    return { motivo: 'La pasarela rechazó el cobro. Hay que revisar la tarjeta de la familia.', codigo: null };
}

/**
 * ¿Este evento es de una cuota de jugador?
 * Devuelve los ids de inscripción si lo es, o null.
 */
function inscripcionesDe(objeto) {
    const meta = (objeto && objeto.metadata) || {};
    if (!meta.inscripciones) return null;
    const ids = String(meta.inscripciones)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    return ids.length ? ids : null;
}

/**
 * Trata el evento si es de inscripciones. Devuelve true si lo manejó.
 *
 * Quien llama tiene que responder 200 igual: si se devuelve un 500, Stripe
 * reintenta el mismo evento y hay que estar seguro de que el reintento no
 * duplica el cobro. Por eso todo lo que escribe es upsert contra una clave
 * estable.
 */
async function manejar(event, stripe, supabase) {
    switch (event.type) {
        case 'checkout.session.completed':
            return await sesionCompletada(event, stripe, supabase);
        case 'invoice.paid':
            return await facturaPagada(event, stripe, supabase);
        case 'invoice.payment_failed':
            return await facturaFallida(event, stripe, supabase);
        case 'charge.refunded':
            return await cobroDevuelto(event, stripe, supabase);
        case 'customer.subscription.deleted':
            return await suscripcionCancelada(event, stripe, supabase);
        case 'customer.subscription.updated':
            return await suscripcionCaducada(event, stripe, supabase);
        default:
            return false;
    }
}

// ---------------------------------------------------------------------------

async function sesionCompletada(event, stripe, supabase) {
    const sesion = event.data.object;

    // ── La familia acaba de guardar la tarjeta ───────────────────────────
    //
    // En modo 'setup' no se cobró nada: se validó la tarjeta y se guardó la
    // autorización. Lo que hay que hacer es dejarla como forma de pago por
    // defecto del cliente, porque es la que va a usar el club cuando apruebe.
    //
    // Sin esto, la tarjeta queda guardada pero "suelta": al crear la
    // suscripción Stripe no sabría con cuál cobrar y la primera factura
    // quedaría impagada, con la familia convencida de que ya dejó todo listo.
    if (sesion.mode === 'setup') {
        return await tarjetaGuardada(sesion, stripe, supabase);
    }

    const ids = inscripcionesDe(sesion);
    if (!ids || !sesion.subscription) return false;

    const suscripcion = await stripe.subscriptions.retrieve(sesion.subscription);

    // EL CORTE A LAS NUEVE CUOTAS.
    //
    // Checkout no acepta "cancelá después de N cobros", así que se pone acá,
    // que es el primer momento en que la suscripción existe. Sin esto la
    // familia paga doce meses en vez de nueve y se entera en julio.
    //
    // EL ANCLA ES EL PRIMER COBRO, NO EL FIN DEL PERÍODO EN CURSO
    //
    // Y no son lo mismo, porque a quien se inscribe antes de octubre se le pone
    // un trial hasta el día 5: ahí `current_period_end` es la fecha del PRIMER
    // cobro, mientras que para quien se suma en enero —sin trial— es la del
    // SEGUNDO. Anclar en el sitio equivocado corría el corte un mes, y de un
    // lado sobraba una cuota y del otro faltaba la de junio.
    //
    // Con el primer cobro como ancla, sumarle MESES_DE_CUOTA da el final del
    // noveno período: nueve cobros, del 5 de octubre al 5 de junio.
    const primerCobro = suscripcion.trial_end || suscripcion.current_period_start;
    if (!suscripcion.cancel_at && primerCobro) {
        const fin = new Date(primerCobro * 1000);
        fin.setMonth(fin.getMonth() + MESES_DE_CUOTA);
        try {
            await stripe.subscriptions.update(suscripcion.id, {
                cancel_at: Math.floor(fin.getTime() / 1000),
                metadata: suscripcion.metadata,
            });
        } catch (e) {
            // Que falle el corte no puede tirar el webhook: el cobro ya está
            // hecho. Queda en el log para arreglarlo a mano.
            console.error(`No se pudo poner el corte a las ${MESES_DE_CUOTA} cuotas en ${suscripcion.id}:`, e.message);
        }
    }

    const customerId = typeof sesion.customer === 'string' ? sesion.customer : sesion.customer?.id;

    // A cada inscripción se le guarda SU línea de la suscripción, no sólo la
    // suscripción. Es lo único que permite después dar de baja a un hermano sin
    // cortarle el cobro al otro: sin esto, la única forma de dejar de cobrarle a
    // uno es cancelar la suscripción de toda la familia.
    //
    // Ojo: cuando dos hermanos tienen la MISMA tarifa, Stripe los junta en una
    // sola línea con cantidad 2. Por eso el item puede repetirse y por eso la
    // columna no es única.
    const lineaDe = await repartirLineas(supabase, suscripcion, ids);

    for (const id of ids) {
        const { error } = await supabase
            .from('inscripciones')
            .update({
                stripe_customer_id: customerId,
                stripe_subscription_id: suscripcion.id,
                stripe_subscription_item_id: lineaDe.get(id) || null,
                estado_cobro: 'al_dia',
            })
            .eq('inscripcion_id', id);
        if (error) throw new Error(`inscripciones: ${error.message}`);
    }

    const sinLinea = ids.filter((id) => !lineaDe.get(id)).length;
    console.log(
        `Cuotas domiciliadas: ${ids.length} inscripción(es), suscripción ${suscripcion.id}` +
            (sinLinea ? ` — OJO: ${sinLinea} sin línea identificada` : '')
    );
    return true;
}

/**
 * Qué línea de la suscripción paga a cada inscripción.
 *
 * Se cruza por precio: cada inscripción tiene su tramo y su variante, de ahí
 * sale el stripe_price_id del catálogo, y se busca la línea con ese precio.
 * Dos hermanos con la misma tarifa caen en la misma línea, que es exactamente
 * lo que hizo Stripe al juntarlos con cantidad 2.
 *
 * Si algo no cruza se deja en null y se avisa por log en vez de adivinar:
 * asignar la línea equivocada haría que dar de baja a uno le quite la cuota al
 * otro, que es peor que no poder darlo de baja automáticamente.
 */
async function repartirLineas(supabase, suscripcion, ids) {
    const mapa = new Map();
    const items = (suscripcion.items && suscripcion.items.data) || [];
    if (!items.length) return mapa;

    const { data: inscripciones } = await supabase
        .from('inscripciones')
        .select('inscripcion_id, temporada, tarifa_tramo, tarifa_variante')
        .in('inscripcion_id', ids);

    const { data: precios } = await supabase
        .from('precios')
        .select('concepto, variante, tramo, stripe_price_id')
        .eq('concepto', 'mensualidad');

    for (const i of inscripciones || []) {
        const precio = (precios || []).find(
            (p) => p.variante === i.tarifa_variante && p.tramo === i.tarifa_tramo
        );
        if (!precio || !precio.stripe_price_id) continue;
        const item = items.find((it) => it.price && it.price.id === precio.stripe_price_id);
        if (item) mapa.set(i.inscripcion_id, item.id);
    }
    return mapa;
}

// ---------------------------------------------------------------------------

/**
 * Deja la tarjeta recién guardada como la forma de pago por defecto.
 *
 * Y marca las inscripciones de la familia como "tarjeta lista", que es lo que
 * mira la bandeja del club para saber si al aprobar va a poder cobrar o si esa
 * familia se quedó a medias.
 */
async function tarjetaGuardada(sesion, stripe, supabase) {
    const tutorId = (sesion.metadata || {}).tutor_id;
    const temporada = (sesion.metadata || {}).temporada;
    if (!tutorId || !sesion.setup_intent) return false;

    const intento = await stripe.setupIntents.retrieve(
        typeof sesion.setup_intent === 'string' ? sesion.setup_intent : sesion.setup_intent.id
    );
    const metodo = intento.payment_method;
    if (!metodo) {
        console.warn(`Sesión de tarjeta ${sesion.id} sin método de pago.`);
        return false;
    }

    const customerId = typeof sesion.customer === 'string' ? sesion.customer : sesion.customer?.id;
    await stripe.customers.update(customerId, {
        invoice_settings: { default_payment_method: typeof metodo === 'string' ? metodo : metodo.id },
    });

    const { error } = await supabase
        .from('inscripciones')
        .update({ stripe_customer_id: customerId, tarjeta_lista_at: new Date().toISOString() })
        .eq('tutor_id', tutorId)
        .eq('temporada', temporada)
        .not('estado', 'in', '(baja,rechazada)');
    if (error) throw new Error(`inscripciones: ${error.message}`);

    console.log(`Tarjeta guardada para el tutor ${tutorId} (cliente ${customerId}).`);

    // ── Y SE PONE EL COBRO EN MARCHA, AHORA ──────────────────────────────
    //
    // Antes esto terminaba aqui: la tarjeta quedaba guardada y no pasaba nada
    // mas. El club le pedia la tarjeta a una familia, la familia la dejaba esa
    // misma noche, y el dinero se quedaba quieto hasta que alguien entraba a la
    // bandeja, se daba cuenta y apretaba "Reintentar el cobro". A Evan Pikett lo
    // dejo un dia entero parado.
    //
    // El cobro NO se reimplementa aqui: se llama a la app, que es donde vive
    // cobrarAlAprobar() con toda su logica -las dos tandas del pago anual, el
    // corte a las nueve cuotas, la metadata que el webhook necesita despues, el
    // tope de no cobrar mas que la tarifa base-. Copiarla seria tener dos
    // verdades sobre cuanto se le cobra a una familia.
    //
    // No hace falta configurar ningun secreto nuevo: se deriva de la service
    // role que los dos repos ya comparten, y la clave en si nunca viaja.
    //
    // SI FALLA, NO PASA NADA GRAVE: se registra y se sigue. Esta funcion le tiene
    // que devolver 200 a Stripe pase lo que pase; si no, Stripe reintenta el
    // evento y la tarjeta se guardaria dos veces. El cobro se puede disparar
    // despues a mano desde la bandeja, que es como se hacia hasta ahora.
    try {
        await avisarALaAppDeLaTarjeta(tutorId, temporada);
    } catch (e) {
        console.error('No se pudo poner el cobro en marcha tras la tarjeta:', e && e.message);
    }

    return true;
}

/**
 * Le dice a la app que esta familia ya tiene tarjeta y que arranque el cobro.
 *
 * El token sale de un HMAC de la service role, no de una variable nueva: una
 * variable que hay que acordarse de poner en dos proyectos de Vercel es una
 * variable que un dia falta, y entonces esto dejaria de funcionar sin que nadie
 * se entere.
 */
async function avisarALaAppDeLaTarjeta(tutorId, temporada) {
    const clave = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!clave) return;
    const crypto = require('crypto');
    const token = crypto.createHmac('sha256', clave).update('cobrar-al-llegar-tarjeta').digest('hex');
    const base = process.env.APP_URL || 'https://app.menorcarugbyclub.com';

    const r = await fetch(`${base}/api/inscripciones/cobrar-al-llegar-tarjeta`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cobro-token': token },
        body: JSON.stringify({ tutor_id: tutorId, temporada }),
    });
    const txt = await r.text();
    if (!r.ok) throw new Error(`la app respondio ${r.status}: ${txt.slice(0, 200)}`);
    console.log(`Cobro disparado tras la tarjeta del tutor ${tutorId}: ${txt.slice(0, 200)}`);
}

async function facturaPagada(event, stripe, supabase) {
    const factura = event.data.object;

    // ── La temporada pagada por adelantado ───────────────────────────────
    //
    // No viene de ninguna suscripción: es una factura suelta con la ficha y las
    // nueve cuotas juntas, que se crea al aprobar cuando la familia eligió
    // pagar todo de una vez. Se reconoce por su metadata.
    //
    // Sin esto caería por el camino de los socios y el dinero entraría en
    // Stripe sin quedar anotado en el libro del club.
    // Cualquier factura SUELTA que hayamos emitido nosotros: la del pago anual y
    // la de la matrícula del hermano que se suma después. Se reconocen por su
    // metadata. Antes sólo se miraba la anual, así que la ficha del segundo
    // hermano se cobraba y no llegaba nunca al libro.
    if (!suscripcionDeLaFactura(factura) && (factura.metadata || {}).inscripciones) {
        return await facturaSueltaPagada(factura, supabase, event);
    }

    // El id NO se lee de `factura.subscription`: en la versión que entrega el
    // webhook ese campo ya no existe. Ver api/_lib/stripe-factura.js.
    const idSuscripcion = suscripcionDeLaFactura(factura);
    if (!idSuscripcion) return await cuotaDeSocioPagada(factura, stripe, supabase);

    const suscripcion = await stripe.subscriptions.retrieve(idSuscripcion);
    const ids = inscripcionesDe(suscripcion);
    // Sin inscripciones no es de un jugador. Antes se devolvía false y la plata
    // quedaba cobrada en Stripe y ausente del libro: eran las cuotas de socios y
    // gimnasio, 275 € sólo desde el 1/9/2026, mes tras mes.
    if (!ids) return await cuotaDeSocioPagada(factura, stripe, supabase);

    await anotar(supabase, { factura, suscripcion, ids, pagada: true, event, comision: await comisionDe(stripe, factura) });

    // .neq('estado','baja'): sin esto, la factura del mes siguiente le devolvía
    // el estado de cobro a alguien que ya se había dado de baja, y la baja no
    // aguantaba ni un ciclo.
    // Se limpia el motivo del fallo del intento anterior: ya pagó, y si quedara
    // puesto la bandeja seguiría diciendo "por qué no se le cobra" sobre una
    // familia que acaba de pagar.
    const { error } = await supabase
        .from('inscripciones')
        .update({ estado_cobro: 'al_dia', cobro_error: null, cobro_codigo: null })
        .in('inscripcion_id', ids)
        .neq('estado', 'baja');
    if (error) throw new Error(`inscripciones: ${error.message}`);

    return true;
}

/**
 * Anota una factura suelta: la temporada pagada por adelantado, o la matrícula
 * de un hermano que se sumó a una suscripción ya en marcha.
 *
 * Una fila por cada línea de la factura, con el mismo `linea_clave` que el
 * resto: es lo que impide que un reintento de Stripe la anote dos veces.
 */
/**
 * De que es este cobro, mirando el concepto de la linea de Stripe.
 *
 * NO se deduce del `tipo_socio`: el gimnasio es un complemento que contrata
 * cualquiera -un `familiar`, que de cuota paga 0 EUR, o un `gym`-, asi que mirar
 * a la persona en vez de al producto clasifica mal.
 */
function categoriaDeSocio(concepto) {
    const c = String(concepto || '').toLowerCase();
    if (/gimnas|gym|fitness/.test(c)) return 'SOCIOS · GIMNASIO';
    if (/protector/.test(c)) return 'SOCIOS · PROTECTOR';
    if (/socio|soci|cuota|abonad/.test(c)) return 'SOCIOS · NORMAL';
    return 'SOCIOS · SIN CLASIFICAR';
}

/**
 * Lo que se queda Stripe de una factura.
 *
 * Vive en el `balance_transaction` del cargo, no en la factura ni en el cargo: ahi
 * esta lo que de verdad entra al banco. Se guarda con cada cobro para que el panel
 * pueda enseñar el NETO sin llamar a Stripe cada vez que alguien abre la pantalla.
 *
 * Si no se puede averiguar devuelve null, y la fila queda sin comision: mejor un
 * hueco honesto que un numero inventado en la contabilidad del club.
 */
async function comisionDe(stripe, factura) {
    try {
        const cargoId = typeof factura.charge === 'string'
            ? factura.charge
            : (factura.charge && factura.charge.id) || null;
        if (!cargoId) return null;
        const cargo = await stripe.charges.retrieve(cargoId, { expand: ['balance_transaction'] });
        const bt = cargo && cargo.balance_transaction;
        if (!bt || typeof bt !== 'object' || typeof bt.fee !== 'number') return null;
        return bt.fee / 100;
    } catch (e) {
        console.error('comisionDe:', e && e.message);
        return null;
    }
}

/**
 * Una devolucion, al libro, EN NEGATIVO.
 *
 * POR QUE HACIA FALTA
 *
 * El libro sumaba lo que entraba y nunca restaba lo que salia. Las devoluciones
 * se arreglaban a mano: 791 EUR corregidos a dedo en la base (David Riera, Biel
 * Sintes, Ulises Fernandez), y tres reembolsos chicos que nunca se tocaron. Un
 * libro que solo suma no es un libro: es una lista de cobros.
 *
 * SE ANOTA UNA FILA NUEVA, NO SE EDITA LA VIEJA
 *
 * Restarle el importe a la fila del cobro borraria que ese cobro existio. Lo que
 * de verdad paso son DOS hechos: se cobro y despues se devolvio, y el libro tiene
 * que poder contar los dos. Ademas asi el total sale solo sumando.
 *
 * LA CLAVE LLEVA EL ID DEL REEMBOLSO
 *
 * No el de la factura. Una misma factura puede devolverse en varias veces -una
 * parcial hoy y otra manana- y con la clave por factura la segunda pisaria a la
 * primera y el club se quedaria contando una sola.
 */
async function cobroDevuelto(event, stripe, supabase) {
    const cargo = event.data.object;
    if (!cargo.amount_refunded) return false;

    // De que cobro era. Se busca por el charge y, si no, por su factura: el libro
    // guarda la factura, no el cargo.
    let filaOriginal = null;
    if (cargo.invoice) {
        const { data } = await supabase
            .from('ingresos')
            .select('inscripcion_id, socio_id, player_id, cliente, pagador, temporada, concepto, categoria_reporte, tipo_movimiento, stripe_subscription_id')
            .eq('stripe_invoice_id', typeof cargo.invoice === 'string' ? cargo.invoice : cargo.invoice.id)
            .limit(1)
            .maybeSingle();
        filaOriginal = data || null;
    }
    // Sin el cobro original no se sabe de quien es la devolucion. Se anota igual,
    // suelta y visible, en vez de perderla: una fila rara en el libro se
    // investiga; una devolucion ausente no la ve nadie.
    const o = filaOriginal || {};

    const reembolsos = ((cargo.refunds && cargo.refunds.data) || []);
    const filas = [];
    for (const r of reembolsos) {
        const f = new Date((r.created || cargo.created) * 1000);
        const y = f.getUTCFullYear();
        const inicio = f.getUTCMonth() + 1 >= 7 ? y : y - 1;
        filas.push({
            // Por reembolso, no por factura: una factura puede devolverse a plazos.
            linea_clave: `${r.id}:devolucion`,
            inscripcion_id: o.inscripcion_id || null,
            socio_id: o.socio_id || null,
            player_id: o.player_id || null,
            tipo_movimiento: o.tipo_movimiento || 'Mensualidad',
            bucket_concepto: 'DEVOLUCION',
            estado: 'Devuelto',
            origen: 'stripe',
            // EN NEGATIVO: es lo que hace que el total del libro siga siendo
            // correcto sumando, sin que nadie tenga que acordarse de restar.
            importe: -(r.amount / 100),
            fecha_cobro: f.toISOString().slice(0, 10),
            mes: f.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' }),
            temporada: o.temporada || `${inicio}/${inicio + 1}`,
            cliente: o.cliente || null,
            pagador: o.pagador || null,
            concepto: `Devolución${o.concepto ? ` de: ${o.concepto}` : ''}${r.reason ? ` (${r.reason})` : ''}`,
            categoria_reporte: o.categoria_reporte || null,
            stripe_invoice_id: typeof cargo.invoice === 'string' ? cargo.invoice : (cargo.invoice && cargo.invoice.id) || null,
            stripe_customer_id: typeof cargo.customer === 'string' ? cargo.customer : null,
            stripe_subscription_id: o.stripe_subscription_id || null,
            stripe_payment_intent_id: typeof cargo.payment_intent === 'string' ? cargo.payment_intent : null,
            matched: Boolean(filaOriginal),
        });
    }
    if (!filas.length) return false;

    const { error } = await supabase.from('ingresos').upsert(filas, { onConflict: 'linea_clave' });
    if (error) throw new Error(`ingresos (devolucion): ${error.message}`);

    const total = filas.reduce((n, f) => n + f.importe, 0);
    console.log(`Devolucion anotada: ${total.toFixed(2)} EUR (${filas.length} reembolso/s), cargo ${cargo.id}`);
    return true;
}

/**
 * Una cuota de SOCIO o de gimnasio, al libro.
 *
 * POR QUE EXISTE
 *
 * El webhook sólo anotaba lo que podía atar a una inscripción de jugador. Las
 * suscripciones de socios y gimnasio no llevan `metadata.inscripciones`, así que
 * se descartaban en silencio: plata cobrada de verdad, todos los meses, que no
 * aparecía en ningún informe del club.
 *
 * COMO SE ATA
 *
 * `socios` no tiene stripe_customer_id, así que la llave es el EMAIL del cliente.
 * Sirve porque los correos de socios son únicos (62 socios, 62 correos). Si el
 * correo no es de ningún socio NO se inventa nada: se devuelve false y queda sin
 * anotar, que es honesto y visible, en vez de atribuirle el cobro a cualquiera.
 *
 * NO PUEDE ANOTAR DOS VECES: upsert contra `linea_clave`, igual que el resto.
 */
async function cuotaDeSocioPagada(factura, stripe, supabase) {
    let email = String(factura.customer_email || '').trim().toLowerCase();
    if (!email && factura.customer) {
        try {
            const cli = await stripe.customers.retrieve(factura.customer);
            email = String((cli && cli.email) || '').trim().toLowerCase();
        } catch (e) {
            console.error('cuotaDeSocioPagada, cliente:', e && e.message);
        }
    }
    if (!email) return false;

    const { data: socio } = await supabase
        .from('socios')
        .select('id, nombre, apellido, tipo_socio')
        .ilike('email', email)
        .maybeSingle();
    if (!socio) return false;

    const pagadoEn = (factura.status_transitions && factura.status_transitions.paid_at) || factura.created;
    const f = new Date(pagadoEn * 1000);
    // Temporada por fecha, con corte el 1 de julio, igual que el resto del club.
    const y = f.getUTCFullYear();
    const inicio = f.getUTCMonth() + 1 >= 7 ? y : y - 1;
    const nombre = `${socio.nombre} ${socio.apellido || ''}`.trim();
    const concepto = ((factura.lines && factura.lines.data) || [])[0]?.description
        || `Cuota de socio (${socio.tipo_socio})`;

    const { error } = await supabase.from('ingresos').upsert([{
        linea_clave: `${factura.id}:socio:${socio.id}`,
        socio_id: socio.id,
        // Un socio NO es un jugador: sin player_id ni inscripcion_id, y así queda
        // fuera de los informes por categoría y de inscripciones_cobranza.
        player_id: null,
        inscripcion_id: null,
        tipo_movimiento: 'Cuota socio',
        bucket_concepto: 'CUOTA SOCIO',
        estado: 'Pagado',
        origen: 'stripe',
        importe: factura.amount_paid / 100,
        fecha_cobro: f.toISOString().slice(0, 10),
        mes: f.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' }),
        temporada: `${inicio}/${inicio + 1}`,
        cliente: nombre,
        pagador: nombre,
        concepto,
        // La categoria sale de QUE SE COMPRO, no de QUE ES la persona. Un socio
        // `familiar` paga 0 EUR de cuota: si paga algo es el GIMNASIO, que es un
        // complemento ortogonal al tipo y lo contrata cualquiera.
        categoria_reporte: categoriaDeSocio(concepto),
        stripe_invoice_id: factura.id,
        stripe_customer_id: factura.customer || null,
        matched: true,
    }], { onConflict: 'linea_clave' });
    if (error) throw new Error(`ingresos (socio): ${error.message}`);

    console.log(`Cuota de socio anotada: ${nombre} · ${factura.amount_paid / 100} EUR`);
    return true;
}

async function facturaSueltaPagada(factura, supabase, event) {
    const ids = String((factura.metadata || {}).inscripciones || '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
    if (!ids.length) return false;

    const { data: inscripciones } = await supabase
        .from('inscripciones')
        .select('inscripcion_id, player_id, temporada, estado')
        .in('inscripcion_id', ids);
    if (!inscripciones || !inscripciones.length) return false;

    const { data: jugadores } = await supabase
        .from('players')
        .select('player_id, first_name, last_name, category_primary')
        .in('player_id', inscripciones.map((i) => i.player_id));
    const jugadorDe = new Map((jugadores || []).map((j) => [j.player_id, j]));

    const fecha = new Date((factura.status_transitions?.paid_at || event.created) * 1000);
    const fechaISO = fecha.toISOString().slice(0, 10);
    const mes = fecha.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });

    const filas = [];
    for (const i of inscripciones) {
        const j = jugadorDe.get(i.player_id) || {};
        const nombre = `${j.first_name || ''} ${j.last_name || ''}`.trim() || i.player_id;

        // Se anota lo que la factura cobró de verdad, línea por línea, en vez de
        // recalcularlo del catálogo: si alguien tocó un precio entre medias, el
        // libro tiene que decir lo que se cobró.
        for (const l of (factura.lines && factura.lines.data) || []) {
            if (!l.amount) continue;
            const esFicha = /ficha/i.test(l.description || '');
            filas.push(fila({
                factura,
                suscripcion: { id: null },
                inscripcion: i,
                jugador: j,
                nombre,
                pagada: true,
                // 'Mensualidad', NO 'Cuota anual'.
                //
                // `tipo_movimiento` dice QUÉ CLASE de dinero es, no cuántos meses
                // cubre. Un tercer nombre para la cuota rompía los contadores de
                // inscripciones_cobranza, que filtran por este texto: a Austin
                // Edward Holland, que recuperó su cuota de octubre con una factura
                // suelta, el panel le decía «0 de 9 cuotas pagadas» teniendo los
                // 10 € cobrados.
                //
                // Cuántos meses cubre lo dice `concepto` ("9 mensualidades de
                // 45,00 €"), y la vista lo calcula con el importe.
                //
                // La base lo cierra con un CHECK: un nombre que no sea uno de los
                // cuatro canónicos hace fallar el INSERT, y entonces el cobro no
                // llega al libro. Si hace falta uno nuevo, hay que tocar el CHECK
                // a propósito.
                tipo: esFicha ? 'Matrícula' : 'Mensualidad',
                concepto: l.description || `Temporada ${i.temporada}`,
                importe: l.amount / 100,
                fecha: fechaISO,
                mes,
                temporada: i.temporada,
                sufijo: esFicha ? 'ficha' : 'anual',
            }));
        }
    }

    if (filas.length) await anotarFilas(supabase, filas);

    // Se limpia el motivo del intento anterior: ya no es verdad, y si se
    // quedara puesto la bandeja seguiría diciendo "por qué no se le cobra"
    // sobre una familia que acaba de pagar.
    const { error } = await supabase
        .from('inscripciones')
        .update({ estado_cobro: 'al_dia', cobro_error: null, cobro_codigo: null })
        .in('inscripcion_id', ids)
        .neq('estado', 'baja');
    if (error) throw new Error(`inscripciones: ${error.message}`);

    console.log(`Factura suelta ${factura.id} cobrada: ${filas.length} línea(s).`);
    return true;
}

async function facturaFallida(event, stripe, supabase) {
    const factura = event.data.object;

    // Las facturas sueltas también fallan, y hasta ahora se caían por el hueco:
    // facturaPagada las reconocía y ésta no. Consecuencias: el fallo no se
    // anotaba en ningún sitio, y el evento seguía hasta el camino de SOCIOS,
    // que busca por correo — así que el rechazo de la cuota de un hijo podía
    // marcar impagada la ficha de socio de su padre.
    if (!suscripcionDeLaFactura(factura) && (factura.metadata || {}).inscripciones) {
        const ids = String(factura.metadata.inscripciones)
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean);
        if (!ids.length) return false;
        const fallo = await motivoDelFallo(stripe, factura);
        const { error } = await supabase
            .from('inscripciones')
            .update({
                estado_cobro: 'impago',
                cobro_error: fallo.motivo,
                // El codigo LIMPIO, aparte del texto. `cobro_error` mezcla el
                // motivo con la instruccion para el admin y no se le puede mandar
                // a una familia; el codigo es lo que la app traduce a castellano
                // para avisarle (lib/motivos-rechazo.ts). Sin esto el boton
                // "Decirle por que no salio" no aparece para los fallos que
                // detecta el webhook, que son la mayoria de los mensuales.
                cobro_codigo: fallo.codigo,
                cobro_intentado_at: new Date().toISOString(),
            })
            .in('inscripcion_id', ids)
            .neq('estado', 'baja');
        if (error) throw new Error(`inscripciones: ${error.message}`);
        console.warn(`Factura suelta ${factura.id} RECHAZADA para ${ids.length} inscripción(es).`);
        await avisarDelCobroFallido(factura, ids, fallo, event);
        return true;
    }

    const idSuscripcion = suscripcionDeLaFactura(factura);
    if (!idSuscripcion) return false;

    const suscripcion = await stripe.subscriptions.retrieve(idSuscripcion);
    const ids = inscripcionesDe(suscripcion);
    if (!ids) return false;

    await anotar(supabase, { factura, suscripcion, ids, pagada: false, event });

    const fallo = await motivoDelFallo(stripe, factura);
    // .neq('estado','baja'): sin esto, la factura del mes siguiente le devolvía
    // el estado de cobro a alguien que ya se había dado de baja, y la baja no
    // aguantaba ni un ciclo.
    const { error } = await supabase
        .from('inscripciones')
        .update({ estado_cobro: 'impago', cobro_error: fallo.motivo, cobro_codigo: fallo.codigo, cobro_intentado_at: new Date().toISOString() })
        .in('inscripcion_id', ids)
        .neq('estado', 'baja');
    if (error) throw new Error(`inscripciones: ${error.message}`);

    console.warn(`Cuota IMPAGA: factura ${factura.id}, ${ids.length} inscripción(es)`);
    await avisarDelCobroFallido(factura, ids, fallo, event);
    return true;
}

/**
 * Le pasa el rechazo a la app, que lo apunta, le escribe a la familia y avisa
 * al club (comision.directiva@).
 *
 * POR QUE EXISTE
 *
 * Hasta noviembre de 2026 un cobro rechazado se anotaba en la base y nada mas:
 * el club se enteraba solo si alguien entraba a mirar Cobros, y la familia solo
 * si alguien del club se acordaba de escribirle.
 * Por este webhook pasan TODOS los rechazos (el mensual de Stripe, el del
 * primer cobro al aprobar, el de «Reintentar»), asi que es el unico sitio desde
 * el que hace falta avisar.
 *
 * Los correos NO se arman aqui: la plantilla, la traduccion de los motivos del
 * banco y el registro de Enviados viven en la app. Aqui solo se le pasa lo que
 * unicamente sabe Stripe: cuanto era, que intento es y cuando lo reintenta.
 *
 * NUNCA LANZA. Este webhook le debe un 200 a Stripe pase lo que pase; si el
 * aviso falla se registra y se sigue. La app ademas no repite un aviso que ya
 * salio, asi que un reenvio del mismo evento no manda dos correos.
 *
 * `socios` es para cuando lo rechazado es la cuota de un SOCIO (lo llama
 * stripe-webhook.js, que es quien los reconoce por el correo). Ahi `ids` va
 * vacio, la app solo avisa al club y al socio no se le escribe.
 */
async function avisarDelCobroFallido(factura, ids, fallo, event, socios) {
    try {
        const clave = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (!clave) return;
        const crypto = require('crypto');
        const token = crypto.createHmac('sha256', clave).update('aviso-cobro-fallido').digest('hex');
        const base = process.env.APP_URL || 'https://app.menorcarugbyclub.com';
        const centimos = factura.amount_remaining || factura.amount_due || 0;

        const r = await fetch(`${base}/api/inscripciones/aviso-cobro-fallido`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-cobro-token': token },
            body: JSON.stringify({
                inscripciones: ids || [],
                socios: socios || [],
                factura_id: factura.id,
                importe: centimos ? Math.round(centimos) / 100 : null,
                codigo: (fallo && fallo.codigo) || null,
                intento: typeof factura.attempt_count === 'number' ? factura.attempt_count : null,
                proximo_intento: factura.next_payment_attempt
                    ? new Date(factura.next_payment_attempt * 1000).toISOString()
                    : null,
                fecha: event && event.created ? new Date(event.created * 1000).toISOString() : null,
            }),
            // La app tarda unos segundos: consulta a Stripe y manda dos correos.
            // Se la espera, igual que en avisarALaAppDeLaTarjeta, pero con tope:
            // este webhook tiene 15 s (vercel.json) y le debe la respuesta a
            // Stripe. Si la app no contesta a tiempo se sigue; lo normal es que
            // ella termine igual, y si no, el rechazo queda en la base y en la
            // pantalla de Cobros como siempre.
            signal: AbortSignal.timeout(9000),
        });
        const txt = await r.text();
        if (!r.ok) throw new Error(`la app respondio ${r.status}: ${txt.slice(0, 200)}`);
        console.log(`Aviso del cobro fallido ${factura.id}: ${txt.slice(0, 200)}`);
    } catch (e) {
        console.error('No se pudo confirmar el aviso del cobro fallido:', e && e.message);
    }
}

async function suscripcionCancelada(event, stripe, supabase) {
    const suscripcion = event.data.object;
    const ids = inscripcionesDe(suscripcion);
    if (!ids) return false;

    // Se BORRAN los identificadores de la suscripción, no sólo se marca el
    // estado. accion-pagar decide quién puede pagar mirando
    // `stripe_subscription_id`: con la columna puesta y la suscripción muerta,
    // la familia recibía "Ya tenés la cuota domiciliada" y no podía volver a
    // pagar nunca, cuando en realidad no se le estaba cobrando nada. Para
    // salir de ahí había que tocarle la fila a mano en la base.
    //
    // Pasa más de lo que parece: alcanza con que alguien cancele desde el panel
    // de Stripe. OJO: cuando la primera factura no se cobra, Stripe expira la
    // suscripción a las 23 horas pero NO manda este evento, sino
    // `customer.subscription.updated` con status `incomplete_expired`. Eso lo
    // atiende suscripcionCaducada, más abajo.
    //
    // El `stripe_customer_id` SÍ se conserva: es de la familia, no de la
    // suscripción, y reutilizarlo evita clientes duplicados en Stripe.
    //
    // A quien está de baja en el club no se le toca: ahí la cancelación es el
    // final correcto y no queremos ofrecerle pagar otra vez.
    const { error } = await supabase
        .from('inscripciones')
        .update({
            estado_cobro: 'cancelada',
            stripe_subscription_id: null,
            stripe_subscription_item_id: null,
        })
        .in('inscripcion_id', ids)
        .neq('estado', 'baja');
    if (error) throw new Error(`inscripciones: ${error.message}`);

    console.log(`Suscripción ${suscripcion.id} dada de baja: ${ids.length} inscripción(es)`);
    return true;
}

/**
 * La primera factura no se cobró y Stripe dio la suscripción por terminada.
 *
 * Si el banco rechaza la PRIMERA factura, la suscripción queda `incomplete` y a
 * las 23 h Stripe la pasa a `incomplete_expired`: no se revive. Lo avisa con
 * `customer.subscription.updated`, no con `deleted`, y hasta ahora no se
 * atendía. La base seguía apuntando a una suscripción muerta y la familia
 * quedaba atascada: la web le decía «ya está todo en marcha», en la bandeja no
 * salía «Reintentar el cobro», y aunque dejara otra tarjeta no se le cobraba
 * nada. Les pasó a Albert Asensio, César Cubero, Mateo Alva y Samuel Sarcar en
 * octubre de 2026, y hubo que soltarlas a mano.
 *
 * Se sueltan los ids como en suscripcionCancelada, con dos diferencias:
 *
 *  - `estado_cobro` queda en 'impago', NO en 'cancelada'. La familia no se ha
 *    ido: le falló el cobro, y 'cancelada' es el estado de las bajas.
 *  - Sólo se tocan las inscripciones que siguen apuntando a ESTA suscripción. Si
 *    mientras tanto ya se le creó otra, no se le pisa.
 *
 * Al soltarla, volver a dejar la tarjeta pone el cobro en marcha solo
 * (tarjetaGuardada -> la app), y en la bandeja vuelve a salir «Reintentar».
 *
 * No manda ningún correo: a la familia le escribe el club, a mano.
 */
async function suscripcionCaducada(event, stripe, supabase) {
    const suscripcion = event.data.object;
    // De todos los cambios de una suscripción, sólo interesa éste. El resto
    // (metadata, cantidad, fecha de corte) no lo maneja este webhook.
    if (!suscripcion || suscripcion.status !== 'incomplete_expired') return false;
    const ids = inscripcionesDe(suscripcion);
    if (!ids) return false;

    const { data: soltadas, error } = await supabase
        .from('inscripciones')
        .update({
            estado_cobro: 'impago',
            stripe_subscription_id: null,
            stripe_subscription_item_id: null,
        })
        .in('inscripcion_id', ids)
        .eq('stripe_subscription_id', suscripcion.id)
        .neq('estado', 'baja')
        .select('inscripcion_id, cobro_error');
    if (error) throw new Error(`inscripciones: ${error.message}`);

    // Si el motivo del rechazo no llegó a guardarse, que la bandeja diga algo.
    const sinMotivo = (soltadas || []).filter((x) => !x.cobro_error).map((x) => x.inscripcion_id);
    if (sinMotivo.length) {
        const { error: e2 } = await supabase
            .from('inscripciones')
            .update({
                cobro_error:
                    'La primera factura no se pagó y Stripe dio la suscripción por terminada. ' +
                    'Hay que volver a cobrar: que la familia deje otra tarjeta, o reintentar el cobro.',
            })
            .in('inscripcion_id', sinMotivo);
        if (e2) throw new Error(`inscripciones: ${e2.message}`);
    }

    console.warn(
        `Suscripción ${suscripcion.id} caducada (primera factura sin pagar): ${(soltadas || []).length} inscripción(es) liberadas`
    );

    // Si la familia dejó otra tarjeta DURANTE esas 23 h, en su momento la app no
    // pudo hacer nada: la suscripción seguía viva, a medias. Ahora que se ha
    // soltado, se le avisa a la app para que lo intente con esa tarjeta. La app
    // decide: sólo cobra si la tarjeta es más nueva que el último intento, así
    // que sin tarjeta nueva esto no hace nada. Si falla, se registra y se sigue,
    // igual que en tarjetaGuardada: este evento le debe 200 a Stripe.
    const meta = suscripcion.metadata || {};
    if ((soltadas || []).length && meta.tutor_id && meta.temporada) {
        try {
            await avisarALaAppDeLaTarjeta(meta.tutor_id, meta.temporada);
        } catch (e) {
            console.error('No se pudo reintentar el cobro tras la caducidad:', e && e.message);
        }
    }
    return true;
}

// ---------------------------------------------------------------------------
// Escribir en el libro de ingresos
// ---------------------------------------------------------------------------

async function anotar(supabase, { factura, suscripcion, ids, pagada, event, comision = null }) {
    const temporada = temporadaKey();

    const { data: todas, error: errInsc } = await supabase
        .from('inscripciones')
        .select('inscripcion_id, player_id, temporada, estado, tarifa_tramo, tarifa_variante, tarifa_descuentos')
        .in('inscripcion_id', ids);
    if (errInsc) throw new Error(`inscripciones: ${errInsc.message}`);
    if (!todas || !todas.length) {
        console.warn(`Factura ${factura.id} apunta a inscripciones que ya no existen: ${ids.join(',')}`);
        return;
    }

    // A los dados de baja NO se les imputa la cuota, aunque Stripe la haya
    // cobrado. Los ids vienen de la metadata de la SUSCRIPCIÓN, que no se entera
    // de las bajas; sin este filtro, al chico que se fue se le anotaba una cuota
    // nueva cada mes, a su nombre y a su categoría, ensuciando los informes.
    //
    // Lo que se cobró de más aparece solo en la fila de DESCUADRE de abajo, que
    // es justamente donde tiene que verse: que Stripe siga cobrando a alguien de
    // baja es un problema, no algo que haya que cuadrar en silencio.
    const inscripciones = todas.filter((i) => i.estado !== 'baja');
    const deBaja = todas.length - inscripciones.length;
    if (deBaja) {
        console.warn(
            `Factura ${factura.id}: ${deBaja} inscripción(es) de baja siguen en la suscripción ${suscripcion.id}. ` +
                'Hay que quitarles la línea en Stripe.'
        );
    }
    if (!inscripciones.length) return;

    const { data: jugadores } = await supabase
        .from('players')
        // La fecha de nacimiento hace falta para la matrícula: la ficha
        // federativa va por el año de nacimiento, no por la categoría.
        .select('player_id, first_name, last_name, category_primary, dob')
        .in('player_id', inscripciones.map((i) => i.player_id));
    const jugadorDe = new Map((jugadores || []).map((j) => [j.player_id, j]));

    const { data: preciosRows } = await supabase
        .from('precios')
        .select('concepto, variante, tramo, importe')
        .eq('temporada', inscripciones[0].temporada || temporada)
        .eq('activo', true);
    const precio = (concepto, variante, tramo) => {
        const p = (preciosRows || []).find(
            (x) => x.concepto === concepto && x.variante === variante && x.tramo === tramo
        );
        return p && p.importe !== null ? Number(p.importe) : null;
    };

    const { data: descuentos } = await supabase
        .from('descuentos')
        .select('codigo, nombre, tipo, porcentaje, importe, aplica_a')
        .eq('temporada', inscripciones[0].temporada || temporada)
        .eq('activo', true);

    // ¿Esta factura es la primera? La matrícula sólo va en la primera.
    const esPrimera = factura.billing_reason === 'subscription_create';

    // ¿Esta factura lleva cuota mensual, o sólo la matrícula?
    //
    // Con período de espera hasta el 5 de octubre, la PRIMERA factura lleva
    // únicamente la ficha federativa: la línea de la suscripción va a 0 € por
    // estar en prueba. El código daba por hecho que toda factura trae cuota, así
    // que anotaba una mensualidad que nadie había pagado y después la tapaba con
    // una fila de descuadre. El total cuadraba y el detalle mentía: el libro
    // decía que una familia pagó la cuota de septiembre cuando no existe.
    //
    // Se mira la factura, que es lo que pasó de verdad, en vez del catálogo, que
    // es lo que debería pasar.
    // OJO al distinguirlas: la línea de la MATRÍCULA también lleva
    // `subscription`, porque se carga sobre la primera factura de la
    // suscripción. Lo que las separa es de dónde cuelgan: la matrícula es un
    // invoice item y la cuota es una línea de la suscripción.
    const esCuota = (l) => {
        const padre = l.parent || {};
        if (padre.invoice_item_details) return false; // matrícula
        if (padre.subscription_item_details) return true; // cuota (basil)
        return Boolean(l.subscription) && !l.invoice_item; // cuota (acacia)
    };
    const hayCuota = (factura.lines && factura.lines.data ? factura.lines.data : []).some(
        (l) => l.amount > 0 && esCuota(l)
    );
    // Y lo mismo con la ficha: la primera factura ya no la lleva siempre. Si la
    // ficha estaba pagada (la tanda 1 de un pago anual que después se pasó a
    // mensual, o una suscripción cancelada tras pagarla), la app crea la
    // suscripción SIN ella. Anotarla igual por ser la primera metía en el libro
    // una ficha cobrada que nadie pagó, tapada con un descuadre negativo.
    const hayFicha = (factura.lines && factura.lines.data ? factura.lines.data : []).some(
        (l) => l.amount > 0 && !esCuota(l)
    );
    const fecha = new Date((factura.status_transitions?.paid_at || event.created) * 1000);
    const fechaISO = fecha.toISOString().slice(0, 10);
    const mes = fecha.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });

    const filas = [];
    let suma = 0;

    for (const i of inscripciones) {
        const j = jugadorDe.get(i.player_id) || {};
        const nombre = `${j.first_name || ''} ${j.last_name || ''}`.trim() || i.player_id;

        // Si la factura no trae cuota —primera factura con espera hasta
        // octubre— no se anota ninguna: sólo va la matrícula.
        if (!hayCuota) {
            if (esPrimera && hayFicha) {
                const matriculaSola = precio(
                    'ficha_anual',
                    varianteDeFicha(i.tarifa_variante),
                    tramoDeFicha(j.dob, Number(String(i.temporada || temporada).slice(0, 4)))
                );
                if (matriculaSola !== null) {
                    suma += matriculaSola;
                    filas.push(fila({
                        factura, suscripcion, inscripcion: i, jugador: j, nombre, pagada,
                        tipo: 'Matrícula',
                        concepto: `Ficha anual ${i.temporada || temporada}`,
                        importe: matriculaSola,
                        fecha: fechaISO,
                        mes,
                        temporada: i.temporada || temporada,
                        sufijo: 'ficha',
                    }));
                }
            }
            continue;
        }

        const base = precio('mensualidad', i.tarifa_variante, i.tarifa_tramo);
        if (base === null) {
            console.warn(`Sin precio de mensualidad para ${nombre} (${i.tarifa_variante}/${i.tarifa_tramo})`);
            continue;
        }
        const conDescuento = importeFinal(base, 'mensualidad', i.tarifa_descuentos || [], descuentos || []);
        suma += conDescuento;

        filas.push(fila({
            factura, suscripcion, inscripcion: i, jugador: j, nombre, pagada,
            tipo: 'Mensualidad',
            concepto: `Cuota ${mes}`,
            importe: conDescuento,
            fecha: fechaISO,
            mes,
            temporada: i.temporada || temporada,
            sufijo: 'mensualidad',
        }));

        if (esPrimera && hayFicha) {
            // Los dos ejes otra vez: la cuota va por la categoría y la ficha
            // por el año de nacimiento, y la ficha de la federación no lleva
            // los descuentos del club. Buscándola por `tarifa_tramo` y por la
            // variante de la cuota, a un chico de 17 se le anotaban 235 €
            // donde Stripe le había cobrado 300, y el libro de ingresos
            // arrancaba la temporada descuadrado en 65 € por cabeza.
            const matricula = precio(
                'ficha_anual',
                varianteDeFicha(i.tarifa_variante),
                tramoDeFicha(j.dob, Number(String(i.temporada || temporada).slice(0, 4)))
            );
            if (matricula !== null) {
                suma += matricula;
                filas.push(fila({
                    factura, suscripcion, inscripcion: i, jugador: j, nombre, pagada,
                    tipo: 'Matrícula',
                    concepto: `Ficha anual ${i.temporada || temporada}`,
                    importe: matricula,
                    fecha: fechaISO,
                    mes,
                    temporada: i.temporada || temporada,
                    sufijo: 'ficha',
                }));
            }
        }
    }

    // Lo que Stripe cobró de verdad, contra lo que dice el catálogo. Si no
    // coinciden, se anota la diferencia en vez de esconderla: un descuadre de
    // 3 € repetido diez meses son 30 € que nadie encuentra en marzo.
    const cobrado = Math.round((factura.amount_paid || factura.amount_due || 0)) / 100;
    const diferencia = Math.round((cobrado - suma) * 100) / 100;
    if (Math.abs(diferencia) >= 0.01) {
        filas.push({
            fecha_cobro: fechaISO,
            mes,
            importe: diferencia,
            cliente: factura.customer_name || factura.customer_email || 'Stripe',
            pagador: factura.customer_email || null,
            concepto: `DESCUADRE de la factura ${factura.id}: Stripe cobró ${cobrado} € y el catálogo dice ${suma} €`,
            estado: pagada ? 'Pagado' : 'Error en el pago',
            temporada,
            tipo_movimiento: 'Mensualidad',
            bucket_concepto: 'REVISAR',
            categoria_reporte: 'REVISAR',
            matched: false,
            origen: 'stripe',
            linea_clave: `${factura.id}:descuadre:ajuste`,
            stripe_customer_id: typeof factura.customer === 'string' ? factura.customer : null,
            stripe_subscription_id: suscripcion.id,
            stripe_invoice_id: factura.id,
            stripe_payment_intent_id: null,
            fecha_vencimiento: factura.due_date ? new Date(factura.due_date * 1000).toISOString().slice(0, 10) : null,
        });
        console.warn(`Descuadre en la factura ${factura.id}: Stripe ${cobrado} € vs catálogo ${suma} €`);
    }

    if (!filas.length) return;
    // La comision se REPARTE entre las lineas en proporcion a su importe.
    //
    // Una factura puede cubrir a dos hermanos y a varios conceptos; cargarsela
    // entera a la primera linea dejaria los informes por categoria con la ficha
    // del mayor comiendose toda la comision de la familia. Proporcional es lo
    // unico que hace que la suma por categoria siga siendo cierta.
    if (comision !== null && filas.length) {
        const total = filas.reduce((n, f) => n + Number(f.importe || 0), 0);
        if (total > 0) {
            for (const f of filas) {
                f.comision = Math.round((comision * (Number(f.importe || 0) / total)) * 100) / 100;
            }
        }
    }

    await anotarFilas(supabase, filas);
    console.log(`Factura ${factura.id}: ${filas.length} línea(s) en ingresos, ${pagada ? 'cobradas' : 'FALLIDAS'}`);
}

/**
 * Escribe las filas en el libro de ingresos.
 *
 * Upsert contra linea_clave: si Stripe reintenta el evento —y reintenta el
 * MISMO evento si no se le responde 200 a tiempo— se reescribe la misma fila en
 * vez de meter el cobro dos veces. Ya hay 898 € de duplicados en el histórico
 * por algo así.
 */
async function anotarFilas(supabase, filas) {
    const { error } = await supabase
        .from('ingresos')
        .upsert(filas, { onConflict: 'linea_clave' });
    if (error) throw new Error(`ingresos: ${error.message}`);
}

function fila({ factura, suscripcion, inscripcion, jugador, nombre, pagada, tipo, concepto, importe, fecha, mes, temporada, sufijo }) {
    return {
        // La identidad de la linea. Es lo unico que impide que un reintento del
        // webhook cobre dos veces. Ver la migracion 20260927180000.
        linea_clave: `${factura.id}:${inscripcion.inscripcion_id}:${sufijo}`,
        fecha_cobro: pagada ? fecha : null,
        mes,
        importe,
        cliente: nombre,
        pagador: factura.customer_email || null,
        concepto,
        estado: pagada ? 'Pagado' : 'Error en el pago',
        temporada,
        tipo_movimiento: tipo,
        bucket_concepto: tipo === 'Matrícula' ? 'MATRICULA' : 'CUOTA',
        categoria_reporte: jugador.category_primary || null,
        categoria_jugador: jugador.category_primary || null,
        matched: true,
        player_id: inscripcion.player_id,
        inscripcion_id: inscripcion.inscripcion_id,
        origen: 'stripe',
        stripe_customer_id: typeof factura.customer === 'string' ? factura.customer : null,
        stripe_subscription_id: suscripcion.id,
        stripe_invoice_id: factura.id,
        stripe_payment_intent_id:
            typeof factura.payment_intent === 'string' ? factura.payment_intent : null,
        fecha_vencimiento: factura.due_date
            ? new Date(factura.due_date * 1000).toISOString().slice(0, 10)
            : null,
    };
}

module.exports = { manejar, MESES_DE_CUOTA, motivoDelFallo, avisarDelCobroFallido };
