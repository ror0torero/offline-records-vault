# ADR 003 · Bind private browser sync to the active session

**Status** Implemented and verified with a synthetic browser fixture. The PostgreSQL integration run is pending.

## Decision

- Exchange a provisioned device credential for an opaque browser token stored in an HTTP-only, same-site cookie. Store its digest in PostgreSQL. The session lasts up to eight hours and stops working when the device credential expires or is revoked. Sign-in rotates the previous token and sign-out invalidates it.
- Bind each browser data request to the session identifier the tab originally opened. When the cookie changes, the server rejects the old binding. A same-origin notification locks other tabs promptly and the client ignores results from its previous session.
- Partition IndexedDB by account and device. Keep saved pending edits on sign-out so the original device can sync them later. Start the private app only after checking the session with the server. Keep private assets and data out of the demo service-worker cache.

## Release boundary

Browser sessions are for the loopback development workspace. Cookies are scoped to the host and path and shared across tabs for that host. Use a dedicated browser profile during development. The public deployment needs HTTPS, `Secure` cookies, an OIDC session flow, and a policy for private data cached on the device. The current local cache is readable by the owner of the browser profile.
