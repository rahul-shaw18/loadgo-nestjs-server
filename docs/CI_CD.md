# CI/CD

## Branch -> API -> deploy target

| Git branch | PHP API (chosen at runtime)    | Socket service (Render)                    |
| ---------- | ------------------------------ | ------------------------------------------ |
| `main`     | https://loadgo.in/loadgo/      | https://loadgo-nestjs-server.onrender.com  |
| `staging`  | https://loadgo.in/loadgotest/  | https://loadgo-nestjs-test.onrender.com    |
| any other  | https://loadgo.in/loadgotest/  | (not deployed; safe default is TEST)       |

The API is chosen in `src/config/environment.ts` when the server starts. Render sets
`RENDER_GIT_BRANCH` for Git-backed services, so no file or toggle needs editing.
Precedence (first match wins):

1. `PHP_API_BASE_URL` (explicit URL override)
2. `BACKEND_URL` (legacy explicit URL override)
3. `APP_ENV` (`live`, `production`, `prod` or `main` means live; anything else means test)
4. `RENDER_GIT_BRANCH` (`main` means live; anything else means test)
5. Default: test

Startup logs show the choice, for example
`Environment: live (source: RENDER_GIT_BRANCH, branch: main)`. No secrets are logged.

## CI (GitHub Actions)

`.github/workflows/ci.yml` runs on push and pull request to `staging` and `main`:
`npm ci`, `npm run lint:ci` (no `--fix`), `npm run typecheck`, `npx jest --ci`, `npm run build`.

Deploys are done by Render's own Git integration, not by GitHub Actions.

## Secrets and variables

None needed in GitHub. On Render (names only): `PORT` (set by Render), `BACKEND_SERVICE_TOKEN`
(optional), and optional overrides `PHP_API_BASE_URL`, `BACKEND_URL`, `APP_ENV`,
`BACKEND_PATCH_LIVE_TRIP_PATH`, `BACKEND_PATCH_DRIVER_PATH`, `BACKEND_GET_LIVE_TRIP_PATH`.

## How to release

1. Open a PR into `staging`; CI must be green. Merging auto-deploys the test service.
2. Check the test service, then open a PR from `staging` into `main`. Merging auto-deploys the live service.

## One-time Render dashboard steps

1. Test service (`loadgo-nestjs-test`): Settings -> Build & Deploy -> Branch = `staging`, Auto-Deploy = On Commit.
2. Live service (`loadgo-nestjs-server`): Branch = `main`, Auto-Deploy = On Commit.
3. Order matters: `main` was cut before this change. Switch the live service to `main` only after
   `staging` has been merged into `main`. Otherwise it runs code whose default is the TEST API.
   As a stopgap, set `BACKEND_URL=https://loadgo.in/loadgo/` on the live service.
4. On both services, open Environment and delete `BACKEND_URL`, `PHP_API_BASE_URL` and `APP_ENV`
   if present. Any of them overrides the branch. The startup log line shows which source won.
5. After the first deploy, check the startup log line on both services to confirm `RENDER_GIT_BRANCH` is present.

## Lint

All lint errors were fixed in code. No ESLint rule was relaxed. Two tiny behaviour changes came
from `no-base-to-string` fixes in `trip-record.util.ts`: fare extraction skips non-primitive values
instead of returning `'[object Object]'`, and a status given as a one-element array no longer
matches a text label. The stale `test/app.e2e-spec.ts` scaffold is left out of CI. Warnings remain
(unsafe `any` use and floating promises) and do not fail CI.
