# Third-party notices

Baskule's original code is licensed under the [MIT license](LICENSE).
Retained third-party code and assets keep their respective licenses and notices.

- `app/` is derived from [T3 Code](https://github.com/pingdotgg/t3code), copyright T3 Tools Inc., under its [MIT license](app/LICENSE).
- `deploy/celld/patches/` contains changes to [celld](https://github.com/denoland/celld), copyright Deno Land Inc., under its [Apache-2.0 license](deploy/celld/upstream-LICENSE). Its [notices](deploy/celld/upstream-NOTICE) and the official runtime image's license files are retained.
- `platform/src/control/plugins/` adapts the plugin marketplace parsing, completeness rules, category and recommendation tables, and the Composio and Pipedream integrations of [Rakazo](https://github.com/elie222/rakazo), copyright 2026 Rakazo contributors, under its [Apache-2.0 license](platform/src/control/plugins/rakazo-LICENSE). Adapted files say so in their first line.
- The web, desktop, and mobile clients bundle MIT-licensed [General Translation](https://github.com/generaltranslation/gt) packages. The client license bundles include the notices from the installed packages.
- Nested notices for bundled libraries, fonts, native components and dependency archives remain with their source. Preserve them when redistributing those components.

[Source provenance](source-provenance.json) records the upstream sources and their licenses.

## pi-web-search

Baskule adapts provider request shapes from [pi-web-search 1.7.0](https://github.com/ttttmr/pi-web-search) in `platform/src/agent/pi/web-search.ts`.

Copyright (c) ttttmr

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
