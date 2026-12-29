# Third-Party Open-Source Notices

`douyin-im-bridge` builds upon and reuses the following open-source projects. We gratefully acknowledge their authors and preserve all upstream copyright and license notices below.

---

## 1. `@alemonjs/douyin` (MIT License)

- **Repository**: https://github.com/lemonade-lab/alemonjs
- **Author**: lemonade / AlemonJS contributors
- **Usage**: Used via npm dependency (`@alemonjs/douyin/sdk`) for Douyin IM WebSocket inbound message reception, friend list synchronization, message content parsing, and chat history readback verification.
- **License**: MIT License (as packaged in `@alemonjs/douyin@2.1.2/LICENSE`)

> Upstream notice from `@alemonjs/douyin/THIRD_PARTY_NOTICES.md`:
> The SDK core and API helpers in `@alemonjs/douyin` are adapted from [dmmdekkd/karin-plugin-adapter-douyin](https://github.com/dmmdekkd/karin-plugin-adapter-douyin) at commit `6bdff315ad9b8b5484d80b12f3349e755b0942ab`.

```text
MIT License

Copyright (c) 2024 karinjs
Copyright (c) lemonade-lab / AlemonJS contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 2. `playwright-core` (Apache License 2.0)

- **Repository**: https://github.com/microsoft/playwright
- **Copyright**: Copyright (c) Microsoft Corporation
- **Usage**: Used via npm dependency (`playwright-core`) to connect to an isolated Chromium instance over Chrome DevTools Protocol (CDP) for single-login cookie extraction and official web UI message dispatch.
- **License**: Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0)

---

## 3. `ws` (MIT License)

- **Repository**: https://github.com/websockets/ws
- **Copyright**:
  - Copyright (c) 2011 Einar Otto Stangvik <einaros@gmail.com>
  - Copyright (c) 2013 Arnout Kazemier and contributors
  - Copyright (c) 2016 Luigi Pinca and contributors
- **Usage**: Used for the universal bidirectional WebSocket API, OneBot v11 client/server transport, and Discord Gateway v10 client.
- **License**: MIT License

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

---

## 4. `zod` (MIT License)

- **Repository**: https://github.com/colinhacks/zod
- **Copyright**: Copyright (c) 2020 Colin McDonnell
- **Usage**: Runtime configuration schema validation and TypeScript type inference (`src/config.ts`).
- **License**: MIT License

---

## 5. `@tencent-connect/qqbot-nodejs` (MIT License)

- **Package**: https://www.npmjs.com/package/@tencent-connect/qqbot-nodejs
- **Usage**: QQ Official Bot media types and chunked uploads for large attachments.

---

## 6. HEIC comment image conversion

- **`heic-convert`** and **`heic-decode`** (ISC) — convert HEIC comments to JPEG for QQ.
- **`libheif-js`** (LGPL-3.0) — HEIF decoder, distributed as a separate npm dependency. [Source and license](https://github.com/catdad-experiments/libheif-js).
- **`jpeg-js`** (BSD-3-Clause) — JPEG encoding.

---

## 7. Transitive & Container Runtime Components

- **`protobufjs`** (BSD-3-Clause, Copyright (c) 2016 Daniel Wirtz) — transitive dependency of `@alemonjs/douyin`.
- **OneBot v11 Protocol Specification** (CC-BY-4.0 / open community specification, https://onebot.dev/) — protocol interface implemented in `src/adapters/onebot11.mjs`.
- **Docker image optional runtime tools**: Chromium (BSD-style), Xvfb (MIT), x11vnc (GPL-2.0, invoked as an external OS binary in the container image, not linked into the Node.js application), noVNC (MPL-2.0), websockify (LGPL-3.0).
