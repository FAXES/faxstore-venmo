/**
 * Venmo for FaxStore - by Weblutions
 *
 * Adds a Venmo button at checkout using the store's PayPal API keys. PayPal only offers Venmo to US PayPal business
 * accounts charging in USD, so it's offered when PayPal is on and the store charges in USD. Like PayPal, it uses the
 * sandbox in developer mode. The button label is in apps/configs/venmo.json.
 */
const { log } = require('../src/utils/log');

const VERSION = '1.0.0';
const APP_ID = 'venmo';

module.exports = async function(app, connection, bot, faxstore) {
    if(!faxstore.payments?.register) return log(`@BOLD@RED[VENMO]: @RESETVenmo needs FaxStore 3.4.0 or newer. Update FaxStore to use it.`);
    const {getUserInfo, hasPermission, createAuditLog, config} = faxstore.core;
    const p = config.payments, sandbox = !!config.siteInformation?.developerMode;
    const cfg = faxstore.apps.config(APP_ID, {label: 'Pay with Venmo'});
    // Read on each call, as saving the payment settings updates config.payments in place
    const status = () => ({paypal: !!p.usePayPal, keys: !!(p.paypalClientId && p.paypalClientSecret), currency: String(p.currency || '').toUpperCase()});
    const api = sandbox ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com';
    const domain = String(config.siteInformation.domain || '').replace(/\/+$/, '');
    const db = (sql, params = []) => connection.promise().query(sql, params).then(r => r[0]);
    const site = async () => (await db('SELECT * FROM sitesettings WHERE id = 1'))[0] || {};
    if(!p.usePayPal || String(p.currency).toUpperCase() !== 'USD') log(`@BOLD@YELLOW[VENMO]: @RESETVenmo shows at checkout once PayPal is on and your store charges in USD.`);

    let token = {value: null, until: 0};
    async function paypal(path, body) {
        if(Date.now() > token.until) {
            const auth = await fetch(`${api}/v1/oauth2/token`, {method: 'POST', body: 'grant_type=client_credentials', headers: {Authorization: `Basic ${Buffer.from(`${p.paypalClientId}:${p.paypalClientSecret}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded'}}).then(r => r.json());
            if(!auth.access_token) throw new Error(`PayPal sign in failed: ${auth.error_description || auth.error || 'no token'}`);
            token = {value: auth.access_token, until: Date.now() + (Number(auth.expires_in) - 60) * 1000};
        }
        const res = await fetch(`${api}${path}`, {method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: {Authorization: `Bearer ${token.value}`, 'Content-Type': 'application/json'}});
        return {status: res.status, data: await res.json().catch(() => ({}))};
    }

    faxstore.payments.register(APP_ID, {
        name: 'Venmo', label: cfg.get().label, icon: 'fa-solid fa-mobile-screen', color: '#008CFF', minimum: 0.5,
        enabled: () => { const s = status(); return s.paypal && s.keys && s.currency === 'USD'; },
        async create(checkout) {
            const money = v => ({currency_code: 'USD', value: Number(v).toFixed(2)});
            const {data} = await paypal('/v2/checkout/orders', {
                intent: 'CAPTURE',
                application_context: {brand_name: checkout.store, shipping_preference: 'NO_SHIPPING'},
                purchase_units: [{
                    custom_id: checkout.id, description: `Account Id: ${checkout.user.id}. TOS - ${domain}/tos`,
                    items: checkout.items.map(i => ({name: i.name.slice(0, 127), sku: i.url.slice(0, 127), unit_amount: money(i.amount), quantity: '1'})),
                    amount: {...money(checkout.total), breakdown: {item_total: money(checkout.subtotal), discount: money(checkout.discount), tax_total: money(checkout.tax)}}
                }]
            });
            if(!data.id) throw new Error(`Venmo order failed: ${data.message || JSON.stringify(data.details || data)}`);
            return {url: `${domain}/venmo/pay/${checkout.id}`, reference: data.id};
        },
        async verify(checkout) {
            let {status, data} = await paypal(`/v2/checkout/orders/${encodeURIComponent(checkout.reference)}/capture`, {});
            // 422 when it's already captured or wasn't approved, the order itself says which
            if(status === 422) ({data} = await paypal(`/v2/checkout/orders/${encodeURIComponent(checkout.reference)}`));
            if(data.status !== 'COMPLETED') return {status: 'failed', message: 'Venmo payment not completed.'};
            const capture = data.purchase_units?.[0]?.payments?.captures?.[0], payer = data.payer;
            return {status: 'paid', id: capture?.id || data.id, processorFee: capture?.seller_receivable_breakdown?.paypal_fee?.value || '0.00', email: payer?.email_address || null, name: payer?.name ? `${payer.name.given_name} ${payer.name.surname}` : null};
        }
    });

    app.get('/venmo/pay/:id', async (req, res) => {
        if(!req.isAuthenticated()) return res.redirect(`/login?redirect=${encodeURIComponent(req.originalUrl)}`);
        const checkout = await faxstore.payments.find(String(req.params.id));
        if(checkout?.gateway !== APP_ID || checkout.userId !== String(req.user.id)) return res.redirect('/cart');
        if(checkout.status === 'complete') return res.redirect(`/user/${req.user.id}`);
        res.render('apps/venmo-pay', {userInfo: await getUserInfo(req, res), siteInfo: await site(), checkout, venmo: {clientId: p.paypalClientId, sandbox}});
    });

    async function owner(req, res) {
        if(!req.isAuthenticated()) return void res.redirect('/login');
        const user = await getUserInfo(req, res);
        if(hasPermission(user, 'OWNER')) return user;
        res.render('utils/403', {userInfo: user, siteInfo: await site()});
    }

    app.get('/staff/venmo', async (req, res) => {
        const user = await owner(req, res);
        if(!user) return;
        const [month] = await db('SELECT COUNT(*) AS count, COALESCE(SUM(total), 0) AS total, COALESCE(SUM(processorFee), 0) AS fees FROM payments WHERE method = ? AND createdAt >= ?', ['via Venmo', String(Date.now() - 30 * 86400000)]);
        res.render('apps/venmo-settings', {user, settings: await site(), venmo: {month, config: cfg.get(), status: status(), sandbox}});
    });

    app.post('/backend/venmo/settings', async (req, res) => {
        if(!await owner(req, res)) return;
        cfg.update({label: String(req.body?.label || '').trim().slice(0, 60) || 'Pay with Venmo'});
        faxstore.payments.get(APP_ID).label = cfg.get().label;
        createAuditLog(req.user.id, 'Venmo Settings', 'updated the Venmo settings.');
        res.redirect(`/staff/venmo?n=${encodeURIComponent('Venmo settings saved.')}`);
    });

    faxstore.apps.register({
        id: APP_ID, name: 'Venmo', version: VERSION, author: 'Weblutions', icon: 'mobile-screen', url: 'https://docs.weblutions.com',
        description: 'Let US customers pay with Venmo, using your PayPal business account.',
        staffPage: {name: 'Venmo', link: '/staff/venmo', icon: 'mobile-screen', id: APP_ID}
    }, __filename);
};
