# Task: build the Omen dashboard

Omen is a C++ CLI in this repo that deploys n+ (`.nero`) configs to Kubernetes. Build a local web dashboard for it in `dashboard/`. Read `engine/main.cpp` and `README.md` first. Do not change the engine, tests or CI.

## Stack
- TypeScript, strict mode, one package
- Backend: Node.js + Express
- Frontend: React + Vite
- No database, no auth provider, no UI framework

## How to talk to Omen
- State: `$OMEN_HOME` or `~/.omen`, then `<context>/<name>/` containing `source` (config path), `current.yaml`, `tracked.list` (lines of `kind.group name namespace`), `history/<n>.yaml`
- `omen --context C --name N plan <source>`: exit 0 clean, 1 changes, 2 error. Output is a unified diff plus `will delete:` lines
- `omen ... apply <source>` and `omen ... rollback <source> <n>` read `yes` from stdin to confirm
- `history` versions come from the files; use mtime for the date

## Screens
1. App list: name, context, resource count, status from plan (clean, changes, error)
2. App detail: tracked resources, the plan diff with added and removed lines coloured, Apply button
3. History: versions, view YAML, Rollback button

## API
- `GET /api/apps`
- `GET /api/apps/:context/:name`
- `POST /api/apps/:context/:name/plan`
- `POST /api/apps/:context/:name/apply`
- `GET /api/apps/:context/:name/history/:n`
- `POST /api/apps/:context/:name/rollback/:n`

## Safety rules (required)
- Bind to 127.0.0.1 only; reject requests with a foreign Host or Origin
- Run commands with `spawn`/`execFile` and argument arrays, never a shell
- Only accept context and name values that match an existing state folder
- Apply and rollback need a plan shown first, then a confirm dialog naming the context
- Before sending `yes`, run plan again; if its diff changed (ignore `generation` and temp file paths), show the new one instead
- One running action per app; show the engine's output and exit code

## Done when
- `npm run dev` starts both parts and `npm run build` passes with no type errors
- Tests cover state parsing, name validation and exit code mapping
- README has a short Dashboard section

Work in small steps: API reading state, then plan, then UI, then apply and rollback. Run the build after each step.
