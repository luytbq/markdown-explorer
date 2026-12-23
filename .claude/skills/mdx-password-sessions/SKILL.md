---
name: mdx-password-sessions
description: "markdown-explorer: touching --password, auth.js, sessions, the sign-in page, or the login guess limit."
user-invocable: false
metadata:
  internal: true
---

### --password is a gate in front of the router, and sign-in stands outside the Origin lock

src/auth.js owns sessions; server.js asks it one question per request. The order in the request handler is Host check, mount strip, the gate, then routing. The gate runs before the write routes, so a write without a session is a 401 before originAllowed has looked at it. test/auth.test.js pins that with a PUT carrying no Origin, which would be the lock's 403 if the gate ran later.

The sign-in page is answered in place, a 401 with public/login.html at / and /index.html, rather than a redirect to a url of its own, so the ?path= and the anchor the reader arrived with are still in the address bar when location.reload() lands them on the app. login.html inlines its style and script because /static/ is behind the gate too.

POST /api/login and /api/logout deliberately skip originAllowed. That lock guards a credential the browser attaches on its own, and a sign-in brings its own, so forging one needs the password it would be guessing. The lock's origin is also hard-coded http, so it would refuse every sign-in through an https tunnel, which is the setup this flag exists for. The json content type still applies to both.

The guess limit is global, not per address, because behind a tunnel every request comes from loopback. auth.attempt checks the limit, compares, and counts a failure in one synchronous call, and handleLogin calls it only after the body has been read. Nothing may await between the check and the count: every request waiting at that await passes a check made before its own failure is counted, so a client that sends its headers, holds a thousand bodies back and releases them together gets a thousand guesses answered. That is why auth.js exports attempt and not the check and the compare separately. test/auth.test.js holds bodies back exactly that way; the green tests beside it send headers and body in one packet and pass with the race wide open. A limited attempt is neither compared nor counted, and the limit never looks at an existing session, so spending the budget locks out new sign-ins, never the owner's open tab.

The cookie name carries the listening port, because cookies ignore ports and two instances on one machine under one name would sign each other out. Its Path is the mount point. Sessions are in memory, so a restart signs everyone out.

On the client a 401 from the tree poll or a save goes to sessionEnded: a clean page reloads onto the sign-in, a dirty buffer gets a banner instead, because a reload would throw the buffer away. The e2e specs end the session through page.request, which shares the page's cookies, and fire a focus event to run loadTree rather than wait out the ten-second poll.
