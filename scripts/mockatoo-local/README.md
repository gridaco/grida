# Mock Google sign-in (local)

Use "Continue with Google" against the local Supabase stack, without a Google
OAuth client. [Mockatoo](https://mockatoo.globalunderdog.com/docs/supabase)'s
free hosted mock Google is registered as a Supabase custom OIDC provider,
`custom:mockatoo-google`. Production builds always use real Google.

## Setup

```sh
supabase start
npx -y @mockatoo/mockatoo@0.3.0 supabase init --providers google
```

Rerun the second command after `supabase db reset`, which deletes the provider.

In `editor/.env.local`, add `NEXT_PUBLIC_GRIDA_USE_MOCKATOO_GOOGLE=1`, leave
`NEXT_PUBLIC_GRIDA_USE_INSIDERS_AUTH` unset (it replaces the sign-in page), and
unset `NEXT_PUBLIC_URL` (otherwise the callback goes to that host, which the
local redirect allowlist rejects). Restart `pnpm dev:editor` and open
http://localhost:3000/sign-in.

## Tests

[`editor/e2e/mockatoo-google.spec.ts`](../../editor/e2e/mockatoo-google.spec.ts)
checks that "Continue with Google" reaches the mock's login page. Its full
sign-in test needs `MOCKATOO_TEST_EMAIL` and `MOCKATOO_TEST_PASSWORD` from a
free account at https://app.mockatoo.globalunderdog.com and skips without them.
The spec also reads `editor/.env.local`.

```sh
pnpm --filter editor exec playwright test e2e/mockatoo-google.spec.ts --project="Desktop Chrome"
```

CI runs both in `.github/workflows/mockatoo-google.yml`.
