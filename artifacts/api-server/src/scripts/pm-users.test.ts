import { describe, it, expect } from "vitest";
import { PM_USERS } from "./pm-users";

// These assert invariants computed FROM the roster, never the roster itself. A
// test listing the ten people would die with the same edit that adds the
// eleventh, pass again the moment somebody updated it to match, and catch
// nothing in between.
//
// What makes them worth having is that every failure they describe is silent in
// production. `seed-users.ts` skips an address that already exists and reports
// it as `skipped`, which is also the expected outcome of every ordinary re-run,
// so a roster mistake shows up as an account that never appears and a person
// who cannot log in, weeks later, with a clean run behind it.
describe("the seeded roster", () => {
  it("holds no address twice, compared the way the seed compares", () => {
    // Lower-cased on purpose: `seed-users.ts` normalises before its existence
    // check, so `Mario@` and `mario@` are one account to the product. A test
    // keying on the raw string would call them two and miss the collision.
    const addresses = PM_USERS.map((pm) => pm.email.trim().toLowerCase());

    expect(new Set(addresses).size).toBe(PM_USERS.length);
  });

  it("is already normalised, so the file reads as what gets inserted", () => {
    // Without this the duplicate check above is the only thing standing between
    // a mixed-case entry and a row nobody can find by the address they typed.
    for (const pm of PM_USERS) {
      expect(pm.email).toBe(pm.email.trim().toLowerCase());
    }
  });

  it("names every person, because the name is the operator's only check", () => {
    // `set-password.ts` prints the resolved NAME before an irreversible reset,
    // and that prompt is the sole defence against `rvera@` when `mrivera@` was
    // meant. A blank name turns the guard into a blank line.
    for (const pm of PM_USERS) {
      expect(pm.name.trim()).not.toBe("");
    }
  });

  it("stays inside one address domain, where a typo lands nowhere", () => {
    // The roster is one company's staff by construction, so a domain typo has
    // no legitimate reading. It also fails in the same silent way as a local
    // part typo, and the duplicate check cannot see it: the address is unique,
    // it just belongs to nobody.
    const domains = new Set(PM_USERS.map((pm) => pm.email.split("@").at(-1)));

    expect(domains.size).toBe(1);
  });
});
