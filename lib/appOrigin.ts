/**
 * The canonical public origin for the app, for building links that are meant to leave it.
 *
 * Deliberately a constant rather than `window.location.origin`. This app answers on more than one
 * hostname: app.mybarbets.com, the barbets.vercel.app deployment alias, and inside the Capacitor
 * WebView whatever `server.url` in capacitor.config.ts currently points at. Deriving the origin
 * from the browser means a shared link says whichever hostname the sharer happened to be on.
 *
 * This is only for outbound/shareable URLs. Anything that navigates within the app should stay a
 * relative path, so it keeps working on every hostname (and in the WebView).
 */
export const APP_ORIGIN = 'https://app.mybarbets.com';

/**
 * The staff console (barbets-admin repo). Its own sign-in, same accounts, gated on
 * is_platform_admin(). Linked from You for admins; inside the native app a link to a host other
 * than server.url opens in the system browser, which is what we want for it.
 */
export const ADMIN_ORIGIN = 'https://admin.mybarbets.com';

/** The marketing site. It owns the canonical privacy policy, terms, and support pages. */
export const SITE_ORIGIN = 'https://mybarbets.com';

/**
 * The public contact address, on the company's own domain. Apple checks that an organization's
 * contact details live at the organization's domain, and a reviewer reading the privacy policy
 * will notice an address that belongs to some other company.
 */
export const CONTACT_EMAIL = 'info@mybarbets.com';
