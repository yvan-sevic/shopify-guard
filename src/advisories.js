const CHECKOUT_OR_CUSTOMER_UI = /^(ui_extension|checkout_ui_extension|checkout_post_purchase|customer_account)/i;

function appRepos(app, repo) {
  return app?.repos?.length ? app.repos : [repo];
}

function hasCheckoutOrCustomerUi(app, repo) {
  return appRepos(app, repo).some((item) =>
    (item.extensions || []).some((ext) => CHECKOUT_OR_CUSTOMER_UI.test(ext.type || ""))
  );
}

function surfaceOf(app, repo) {
  return {
    ...(repo?.advisorySurface || {}),
    checkoutOrCustomerUi: hasCheckoutOrCustomerUi(app, repo),
  };
}

export function advisoryApplies(advisory, app, repo) {
  const id = advisory?.id;
  const surface = surfaceOf(app, repo);
  const offlineTokens = !surface.usesOnlineTokens;

  if (id === "GHSA-mjjm-q3mf-5wjg") {
    return Boolean(surface.embedded && surface.getCurrentId && offlineTokens && surface.checkoutOrCustomerUi);
  }
  if (id === "GHSA-5qpw-4jjg-4fwm") {
    return Boolean(surface.posAuth && surface.checkoutOrCustomerUi);
  }
  if (id === "GHSA-m2q8-g9g2-xxc8") {
    return Boolean(
      surface.embedded &&
        surface.validateAuthenticatedSession &&
        surface.tokenExchange &&
        offlineTokens &&
        surface.checkoutOrCustomerUi
    );
  }
  if (id === "GHSA-r8hc-xqqh-wh38" || id === "GHSA-3h8r-q86m-44c7") {
    return Boolean(surface.appProxyHelpers);
  }
  if (id === "GHSA-3cmw-hj8x-7729") {
    return Boolean(surface.restCalls && !surface.removeRest);
  }
  if (id === "GHSA-v44q-8jp9-8wg6") {
    return Boolean(surface.boundaryError && surface.untrustedThrownResponse);
  }
  return true;
}
