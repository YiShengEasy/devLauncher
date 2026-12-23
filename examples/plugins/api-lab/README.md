# API Lab

Static DevLauncher WebView plugin for lightweight API requests.

Features:

- Edit method, URL, query, headers, and body.
- Open a cURL request from Launcher Search as a temporary draft. This mode isolates the request from saved data, never saves edits or history, and only sends on an explicit click.
- Send requests with browser `fetch`.
- View status, time, response headers, and formatted response body.
- Save environments, collections, and recent history locally.
- Run saved collection requests as a smoke-test automation and view pass/fail summaries.
- Import and export API Lab JSON backups.

First version limitation:

- Requests run through browser `fetch`, so some APIs may fail because of CORS.
- Native proxy, certificate, cookie jar, multipart upload, and binary response support are planned for a later DevLauncher native HTTP capability.
