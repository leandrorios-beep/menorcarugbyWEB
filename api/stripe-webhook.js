const { createClient } = require('@supabase/supabase-js');
const { suscripcionDeLaFactura } = require('./_lib/stripe-factura');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

// Disable body parsing — we need the raw body to verify the Stripe signature
module.exports.config = { api: { bodyParser: false } };

module.exports = async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    // Read raw body
    const chunks = [];
    for await (const chunk of req) {
        chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks);

    // Verify Stripe signature
    const sig = req.headers['stripe-signature'];
    let event;
    try {
        event = stripe.webhooks.constructEvent(
            rawBody,
            sig,
            process.env.STRIPE_WEBHOOK_SECRET
        );
    } catch (err) {
        console.error('Webhook signature verification failed:', err.message);
        return res.status(400).json({ error: 'Invalid signature' });
    }

    const supabase = createClient(
        process.env.SUPABASE_URL,
        process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    // ============================================================
    // 0) Cuotas de jugadores
    //
    // Va PRIMERO y sale si lo maneja. Los socios se identifican por el correo
    // del cliente de Stripe; las cuotas, por la metadata de la suscripcion. Si
    // se dejara caer un pago de cuota por el camino de socios, se le marcaria
    // "pagado" a la ficha de socio de cualquiera que tenga ese mismo correo.
    //
    // Si algo falla se devuelve 500 A PROPOSITO: Stripe reintenta, y el
    // reintento es seguro porque todo lo que escribe va contra linea_clave.
    // Tragarse el error con un 200 perderia el cobro para siempre.
    // ============================================================
    try {
        const cobros = require('./_lib/cobros-inscripcion');
        if (await cobros.manejar(event, stripe, supabase)) {
            return res.status(200).json({ received: true, tipo: 'cuota' });
        }
    } catch (e) {
        console.error('Webhook de cuotas:', e && e.message);
        return res.status(500).json({ error: 'Error procesando la cuota' });
    }

    // --- Helper: get customer email from Stripe customer ID ---
    async function getCustomerEmail(customerId) {
        if (!customerId) return null;
        const customer = await stripe.customers.retrieve(customerId);
        return customer.email;
    }

    // --- Helper: buscar socios por email, exacto e insensible a mayusculas ---
    // No sirve .eq: register-socio.js guarda el email tal cual lo escribe el
    // socio, asi que un .eq contra la version en minusculas no matchea a nadie
    // con mayusculas y el pago se pierde en silencio (devuelve 200 y Stripe no
    // reintenta). Tampoco vale pasar el email directo a .ilike: % y _ son
    // comodines de LIKE y estos son UPDATE, con lo que un email con % podria
    // barrer fichas ajenas. Se pide un SUPERCONJUNTO seguro y se filtra en JS.
    async function findSocioIds(email) {
        const target = (email || '').trim().toLowerCase();
        if (!target) return [];
        const pattern = target.replace(/[%_*\\]/g, '_'); // comodin de 1 caracter
        const { data, error } = await supabase
            .from('socios')
            .select('id, email, estado_pago')
            .ilike('email', pattern);
        if (error) throw error;
        return (data || []).filter(r => (r.email || '').trim().toLowerCase() === target);
    }

    // ============================================================
    // 1) First checkout completed — socio just paid for first time
    // ============================================================
    if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        const customerEmail = session.customer_details?.email || session.customer_email;

        if (!customerEmail) {
            console.error('No customer email in checkout session:', session.id);
            return res.status(200).json({ received: true, warning: 'no email found' });
        }

        const fechaPago = new Date(event.created * 1000).toISOString();
        let fechaProximoPago = null;

        if (session.subscription) {
            const subscription = await stripe.subscriptions.retrieve(session.subscription);
            if (subscription.current_period_end) {
                fechaProximoPago = new Date(subscription.current_period_end * 1000).toISOString();
            }
        }

        const updateData = {
            estado_pago: 'completado',
            fecha_pago: fechaPago
        };
        if (fechaProximoPago) {
            updateData.fecha_proximo_pago = fechaProximoPago;
        }

        // Try matching any estado_pago (not just 'pendiente') so gym add-ons
        // and re-subscriptions also get their dates updated
        const ids = (await findSocioIds(customerEmail)).map(r => r.id);
        if (!ids.length) {
            console.warn(`Checkout completed for ${customerEmail} but NO socio matches that email`);
            return res.status(200).json({ received: true, updated: 0, warning: 'no socio matched' });
        }

        const { data, error } = await supabase
            .from('socios')
            .update(updateData)
            .in('id', ids)
            .select('id, nombre, apellido, email');

        if (error) {
            console.error('Supabase update error:', error);
            return res.status(500).json({ error: 'Database update failed' });
        }

        console.log(`Checkout completed for ${customerEmail}. Updated ${data?.length || 0} socio(s)`);
        return res.status(200).json({ received: true, updated: data?.length || 0 });
    }

    // ============================================================
    // 2) Recurring invoice paid — subscription renewed successfully
    // ============================================================
    if (event.type === 'invoice.paid') {
        const invoice = event.data.object;
        const customerEmail = invoice.customer_email || await getCustomerEmail(invoice.customer);

        // OJO: NO es `invoice.subscription`. En la version que entrega el
        // webhook ese campo ya no existe y este bloque salia por aca con un 200
        // silencioso: las renovaciones de socio llevaban siete semanas
        // cobrandose sin que se anotara ninguna. Ver api/_lib/stripe-factura.js.
        const subscriptionId = suscripcionDeLaFactura(invoice);
        if (!customerEmail || !subscriptionId) {
            return res.status(200).json({ received: true });
        }

        const subscription = await stripe.subscriptions.retrieve(subscriptionId);
        const fechaPago = new Date(event.created * 1000).toISOString();
        const fechaProximoPago = subscription.current_period_end
            ? new Date(subscription.current_period_end * 1000).toISOString()
            : null;

        const updateData = {
            estado_pago: 'completado',
            fecha_pago: fechaPago
        };
        if (fechaProximoPago) {
            updateData.fecha_proximo_pago = fechaProximoPago;
        }

        const ids = (await findSocioIds(customerEmail)).map(r => r.id);
        if (!ids.length) {
            console.warn(`Invoice paid for ${customerEmail} but NO socio matches that email`);
            return res.status(200).json({ received: true, updated: 0, warning: 'no socio matched' });
        }

        const { data, error } = await supabase
            .from('socios')
            .update(updateData)
            .in('id', ids)
            .select('id, nombre, apellido, email');

        if (error) {
            console.error('Supabase update error (invoice.paid):', error);
            return res.status(500).json({ error: 'Database update failed' });
        }

        console.log(`Invoice paid for ${customerEmail}. Updated ${data?.length || 0} socio(s)`);
        return res.status(200).json({ received: true, updated: data?.length || 0 });
    }

    // ============================================================
    // 3) Invoice payment failed — recurring charge failed
    // ============================================================
    if (event.type === 'invoice.payment_failed') {
        const invoice = event.data.object;
        const customerEmail = invoice.customer_email || await getCustomerEmail(invoice.customer);

        if (!customerEmail) {
            return res.status(200).json({ received: true });
        }

        // Solo degrada a impago a quien estaba en completado
        const encontrados = await findSocioIds(customerEmail);
        const ids = encontrados
            .filter(r => r.estado_pago === 'completado')
            .map(r => r.id);

        // El aviso al club (comision.directiva@) sale en CADA intento rechazado,
        // tambien en el segundo y el tercero, cuando el socio ya esta en impago
        // y no queda nada que degradar. Por eso se decide aparte de `ids`. A los
        // cancelados y a los que nunca llegaron a pagar no: de ellos no se
        // esperaba ningun cobro.
        //
        // El correo lo arma y lo manda la app, igual que el de las cuotas de
        // jugador; aqui solo se le pasa quien es y lo que sabe Stripe. Nunca
        // lanza: si falla se registra y este webhook contesta lo mismo de siempre.
        const aAvisar = encontrados
            .filter(r => r.estado_pago === 'completado' || r.estado_pago === 'impago')
            .map(r => r.id);
        const avisarAlClub = async () => {
            if (!aAvisar.length) return;
            try {
                const cobros = require('./_lib/cobros-inscripcion');
                const fallo = await cobros.motivoDelFallo(stripe, invoice);
                await cobros.avisarDelCobroFallido(invoice, [], fallo, event, aAvisar);
            } catch (e) {
                console.error('No se pudo avisar del rechazo de la cuota de socio:', e && e.message);
            }
        };

        if (!ids.length) {
            await avisarAlClub();
            return res.status(200).json({ received: true, updated: 0 });
        }

        const { data, error } = await supabase
            .from('socios')
            .update({ estado_pago: 'impago' })
            .in('id', ids)
            .select('id, nombre, apellido, email');

        if (error) {
            console.error('Supabase update error (payment_failed):', error);
            return res.status(500).json({ error: 'Database update failed' });
        }

        await avisarAlClub();
        console.log(`Payment FAILED for ${customerEmail}. Marked ${data?.length || 0} socio(s) as impago`);
        return res.status(200).json({ received: true, updated: data?.length || 0 });
    }

    // ============================================================
    // 4) Subscription cancelled or expired
    // ============================================================
    if (event.type === 'customer.subscription.deleted') {
        const subscription = event.data.object;
        const customerEmail = await getCustomerEmail(subscription.customer);

        if (!customerEmail) {
            return res.status(200).json({ received: true });
        }

        const ids = (await findSocioIds(customerEmail)).map(r => r.id);
        if (!ids.length) {
            return res.status(200).json({ received: true, updated: 0 });
        }

        const { data, error } = await supabase
            .from('socios')
            .update({
                estado_pago: 'cancelado',
                fecha_proximo_pago: null
            })
            .in('id', ids)
            .select('id, nombre, apellido, email');

        if (error) {
            console.error('Supabase update error (subscription.deleted):', error);
            return res.status(500).json({ error: 'Database update failed' });
        }

        console.log(`Subscription cancelled for ${customerEmail}. Updated ${data?.length || 0} socio(s)`);
        return res.status(200).json({ received: true, updated: data?.length || 0 });
    }

    // ── Un REEMBOLSO: avisarle a la familia por correo ──────────────────────
    //
    // Stripe no siempre manda un email de reembolso (depende de la config de la
    // cuenta), asi que lo mandamos nosotros, claro y en castellano, CADA vez que
    // se hace un refund (desde el panel o desde el dashboard de Stripe). Si la
    // carga del correo falla, se registra pero NO se rompe el webhook.
    //
    // OJO: para que esto llegue, el endpoint del webhook en Stripe tiene que
    // tener habilitado el evento `charge.refunded`.
    if (event.type === 'charge.refunded') {
        const charge = event.data.object;
        const email = (charge.billing_details && charge.billing_details.email)
            || charge.receipt_email
            || await getCustomerEmail(charge.customer);
        const importe = (charge.amount_refunded || 0) / 100;
        if (!email || importe <= 0) {
            return res.status(200).json({ received: true, email: false });
        }
        try {
            const nodemailer = require('nodemailer');
            const transporter = nodemailer.createTransport({
                service: 'gmail',
                auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
            });
            const eur = importe.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            await transporter.sendMail({
                from: `"Menorca Rugby Club" <${process.env.GMAIL_USER}>`,
                to: email,
                subject: 'Reembolso de Menorca Rugby Club',
                text:
                    `Hola:\n\n` +
                    `Te confirmamos que te hemos devuelto ${eur} €. El importe vuelve a tu ` +
                    `tarjeta en unos días hábiles, según tu banco.\n\n` +
                    `Si fue por un cambio de tarifa, cuando quieras puedes volver a inscribir en ` +
                    `https://www.menorcarugbyclub.com/inscripcion y se cobrará el importe nuevo.\n\n` +
                    `Cualquier duda, responde a este correo.\n\nGracias,\nMenorca Rugby Club`,
                html:
                    `<p>Hola:</p>` +
                    `<p>Te confirmamos que te hemos devuelto <strong>${eur} &euro;</strong>. ` +
                    `El importe vuelve a tu tarjeta en unos d&iacute;as h&aacute;biles, seg&uacute;n tu banco.</p>` +
                    `<p>Si fue por un cambio de tarifa, cuando quieras puedes volver a inscribir en ` +
                    `<a href="https://www.menorcarugbyclub.com/inscripcion">menorcarugbyclub.com/inscripcion</a> ` +
                    `y se cobrar&aacute; el importe nuevo.</p>` +
                    `<p>Cualquier duda, responde a este correo.</p>` +
                    `<p>Gracias,<br>Menorca Rugby Club</p>`,
            });
            console.log(`Refund email sent to ${email} for ${eur} EUR`);
        } catch (e) {
            console.error('No se pudo mandar el email de reembolso:', e && e.message);
        }
        return res.status(200).json({ received: true, refund_email: true });
    }

    // Event not handled
    return res.status(200).json({ received: true });
};
