import { password } from "onebase/auth";

// Email + password sign-in, no external services.
//
// Built-in sign-up is CLOSED: onebase's `profile` hook is synchronous and cannot read the
// database, so it cannot know whether an owner exists. Maktaba's own route
// `POST /api/account/signup` (onebase/http.ts) applies the rule "the first account is the
// owner; sign-up then closes until the owner reopens it" and creates the account through
// internal.auth.createAccount. See docs/DECISIONS.md.
export default {
  methods: [password({ minLength: 8, signUp: false })],
};
