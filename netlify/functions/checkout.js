const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

exports.handler = async (event) => {
  // Classic (Lambda-style) function: give Netlify Blobs its request context before any store is opened.
  require('@netlify/blobs').connectLambda(event);
  try {
    const params = event.queryStringParameters || {};
    const priceId = params.price;
    const customAmount = params.amount ? parseInt(params.amount, 10) : null;
    const plugin = params.plugin;
    // Custom-amount checkouts (?amount=) are named 'Recording Session' unless ?item= picks one of these.
    const customItemNames = { misc: 'Misc Services' };
    const customItemName = customItemNames[params.item] || 'Recording Session';

    if (plugin) {
      const { getPlugin } = require('./utils/plugins');
      const info = getPlugin(plugin);
      if (!info || !info.live) {
        return { statusCode: 404, body: 'Plugin is not live yet.' };
      }
      // Pay-what-you-want price (min/suggested/max differ per product, e.g. JS-505 is $1/$10/$1,000) lives in
      // Stripe on the plugin's product. The webhook reads metadata.plugin to
      // mint and email the license key after payment.
      const product = await stripe.products.retrieve(info.stripeProductId);
      if (!product.active || !product.default_price) {
        return { statusCode: 404, body: 'Plugin is not live yet.' };
      }
      // Optional promo code via ?promo=CODE. Only honoured when the code's coupon is restricted to THIS
      // plugin's product in Stripe, so site-wide codes (e.g. PRODUCTION50) can never discount a plugin.
      const discounts = [];
      const promo = String(params.promo || '').trim();
      if (promo) {
        const found = await stripe.promotionCodes.list({ code: promo, active: true, limit: 1 });
        const pc = found.data[0];
        // applies_to is only returned when explicitly expanded, and is absent from the coupon nested in a promotion code.
        const coupon = pc ? await stripe.coupons.retrieve(pc.coupon.id || pc.coupon, { expand: ['applies_to'] }) : null;
        const products = coupon && coupon.applies_to && coupon.applies_to.products;
        if (!pc || !Array.isArray(products) || !products.includes(info.stripeProductId)) {
          return { statusCode: 400, body: 'That code is not valid for this plugin.' };
        }
        discounts.push({ promotion_code: pc.id });
      }

      // Owners of our effect pedals pay a lower MINIMUM (Stripe can't discount a pay-what-you-want price): a signed
      // token from /owner-price says how many they own, and that picks a price on the same product with the matching
      // minimum. Ignored on promo checkouts, which are fixed-price.
      let priceId = typeof product.default_price === 'string' ? product.default_price : product.default_price.id;
      let ownerEffects = 0;
      if (params.owner && info.ownerPrices && !discounts.length) {
        const { verifyOwnerToken } = require('./utils/ownerToken');
        const proof = verifyOwnerToken(params.owner, info.id);
        if (!proof.ok) {
          return { statusCode: 400, body: 'That owner price link has expired. Go back to the page and paste your keys again.' };
        }
        const tier = Math.min(proof.count, Object.keys(info.ownerPrices).length);
        if (tier > 0 && info.ownerPrices[tier]) {
          priceId = info.ownerPrices[tier];
          ownerEffects = tier;
        }
      }

      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        // Stripe refuses discounts on pay-what-you-want prices, so a promo checkout uses a fixed $1 price on the
        // same product (a 100%-off code then makes it $0 and the license webhook still runs end to end).
        line_items: discounts.length
          ? [{ price_data: { currency: 'usd', product: info.stripeProductId, unit_amount: 100 }, quantity: 1 }]
          : [{ price: priceId, quantity: 1 }],
        ...(discounts.length ? { discounts } : {}),
        metadata: { plugin: info.id, ...(ownerEffects ? { owner_effects: String(ownerEffects) } : {}) },
        customer_creation: 'always',
        billing_address_collection: 'auto',
        custom_text: {
          submit: { message: 'Your license key is emailed to you right after payment. It works on up to 10 of your machines.' },
        },
        success_url: 'https://juniperstudiollc.com/plugin-thanks?plugin=' + encodeURIComponent(info.id),
        cancel_url: 'https://juniperstudiollc.com/' + (info.page || info.id),
      });
      return { statusCode: 302, headers: { Location: session.url } };
    }

    let price;
    let unitAmount;
    let isSubscription;

    if (priceId) {
      price = await stripe.prices.retrieve(priceId, { expand: ['product'] });
      unitAmount = price.unit_amount;
      isSubscription = price.recurring !== null;
    } else if (customAmount) {
      unitAmount = customAmount;
      isSubscription = false;
    } else {
      return { statusCode: 400, body: 'Missing price or amount parameter' };
    }

    const feeAmount = Math.round(unitAmount * 0.029 + 30);

    const lineItems = [
      priceId
        ? { price: priceId, quantity: 1 }
        : {
            price_data: {
              currency: 'usd',
              product_data: { name: customItemName },
              unit_amount: customAmount,
            },
            quantity: 1,
          },
    ];

    if (feeAmount > 0) {
      const feeItem = priceId && isSubscription
        ? {
            price_data: {
              currency: 'usd',
              product: 'prod_UivoufgNp1yyGp',
              unit_amount: feeAmount,
              recurring: { interval: price.recurring.interval, interval_count: price.recurring.interval_count },
            },
            quantity: 1,
          }
        : {
            price_data: {
              currency: 'usd',
              product: 'prod_UivoufgNp1yyGp',
              unit_amount: feeAmount,
            },
            quantity: 1,
          };
      lineItems.push(feeItem);
    }

    const mode = isSubscription ? 'subscription' : 'payment';

    const productName = price?.product?.name || 'Service';
    const baseAmount = unitAmount / 100;
    const feeDisplay = (feeAmount / 100).toFixed(2);

    const couponId = 'JUNIPER10';
    try {
      await stripe.coupons.retrieve(couponId);
    } catch (couponErr) {
      if (couponErr && couponErr.code === 'resource_missing') {
        await stripe.coupons.create({
          id: couponId,
          percent_off: 10,
          duration: 'once',
          name: 'Email list 10% off',
        });
      }
    }

    const { hasUsedProduction50, findCustomerId } = require('./utils/promo');
    const allowedCoupons = ['JUNIPER10', 'PRODUCTION50', 'PRODUCTION30'];
    const requestedCoupon = allowedCoupons.includes(params.coupon) ? params.coupon : null;
    const email = (params.email || '').trim().toLowerCase();

    const isSaleCoupon = requestedCoupon === 'PRODUCTION50' || requestedCoupon === 'PRODUCTION30';
    if (isSaleCoupon) {
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return { statusCode: 302, headers: { Location: '/coupon-error' } };
      }
      if (await hasUsedProduction50(email)) {
        return { statusCode: 302, headers: { Location: '/coupon-error' } };
      }
    }

    const sessionParams = {
      line_items: lineItems,
      mode,
      success_url: 'https://juniperstudiollc.com/contact?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: 'https://juniperstudiollc.com/services',
      billing_address_collection: 'auto',
      custom_text: {
        submit: {
          message: isSubscription
            ? 'Subscription automatically cancels after 16 weeks. PRODUCTION30 is 30% off a production song and PRODUCTION50 is 50% off album packages, one use per email.'
            : 'PRODUCTION30 is 30% off a production song and PRODUCTION50 is 50% off album packages, one use per email.',
        },
      },
    };

    if (email) {
      const existing = await findCustomerId(stripe, email);
      if (existing) sessionParams.customer = existing;
      else sessionParams.customer_email = email;
    } else if (mode === 'payment') {
      sessionParams.customer_creation = 'always';
    }

    if (requestedCoupon) {
      sessionParams.discounts = [{ coupon: requestedCoupon }];
      if (isSaleCoupon && email) {
        sessionParams.metadata = { coupon: requestedCoupon, email };
      }
    } else {
      sessionParams.allow_promotion_codes = true;
    }

    const session = await stripe.checkout.sessions.create(sessionParams);

    return {
      statusCode: 302,
      headers: { Location: session.url },
    };
  } catch (err) {
    return { statusCode: 500, body: err.message };
  }
};