# Mock Google sign-in (local)

Use "Continue with Google" against the local Supabase stack, without a Google
OAuth client. [Mockatoo](https://mockatoo.globalunderdog.com/docs/supabase)'s
free hosted mock Google is registered as a Supabase custom OIDC provider,
`custom:mockatoo-google`. Production builds always use real Google.

## Setup

```sh
supabase start
sh scripts/mockatoo-local/create-provider.sh
```

Add `NEXT_PUBLIC_GRIDA_USE_MOCKATOO_GOOGLE=1` to `editor/.env.local`, leave
`NEXT_PUBLIC_GRIDA_USE_INSIDERS_AUTH` unset (it replaces the sign-in page), run
`pnpm dev:editor`, and open http://localhost:3000/sign-in.

`supabase db reset` deletes the provider, so run `create-provider.sh` again
after a reset.

## Tests

[`editor/e2e/mockatoo-google.spec.ts`](../../editor/e2e/mockatoo-google.spec.ts)
runs against the editor dev server:

- The credential-free test checks that "Continue with Google" reaches the mock's
  login page.
- The full sign-in test needs `MOCKATOO_TEST_EMAIL` and `MOCKATOO_TEST_PASSWORD`
  from a free account at https://app.mockatoo.globalunderdog.com, and skips
  without them.

The spec reads `editor/.env.local` as well as the environment.

```sh
pnpm --filter editor exec playwright test e2e/mockatoo-google.spec.ts --project="Desktop Chrome"
```

CI runs both in `.github/workflows/mockatoo-google.yml`.
