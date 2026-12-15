# Third-Party Notices

This repository incorporates or adapts open-source software under permissive licenses:

1. **pstack** (`resources/plugins/pstack/`)
   - Copyright (c) 2026 Lauren Tan
   - License: MIT License (full license text preserved in `resources/plugins/pstack/LICENSE`)
   - Source: https://github.com/cursor/plugins/tree/main/pstack
   - Usage: Curated engineering workflows adapted for the four atomic tools (`read`, `write`, `edit`, `bash`) in Yituo·Work.

2. **@earendil-works/pi-ai**
   - License: MIT License
   - Source: https://github.com/badlogic/pi-mono
   - Usage: Imported by subpath (`openai-responses`, `anthropic-messages`, `openai-completions`, `transform-messages`, `overflow`, `transcript`) for native multi-provider protocol handling without native binaries.

3. **Electron / React / Tailwind CSS / Zustand / diff**
   - Respective MIT licenses via npm/Bun dependencies declared in `package.json`.

## Design acknowledgments

YDATA YOLO (MIT, Copyright © 2026 YDATA / yan9651688) informed the task handoff, duplicate read handling and live evaluation design. Work implements these features independently.
