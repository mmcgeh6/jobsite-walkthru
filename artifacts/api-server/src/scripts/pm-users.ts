/**
 * The client-confirmed roster the seed creates accounts from.
 *
 * Its own module for one reason: `seed-users.ts` opens a database pool at
 * import time, so a test that wanted to say anything about this list had to
 * spawn a subprocess to do it. The list is data and the script is behaviour,
 * and only one of them needs a database.
 *
 * **Read the addresses, not the names, when changing this.** Eight of the ten
 * are first initial plus surname, so a mistyped initial does not land on a free
 * address, it lands on a DIFFERENT person who is also on this list: `rvera@`
 * beside `mrivera@`, `tbrown@` beside `cbrown@`. The seed skips an address that
 * already exists, so a duplicate introduced that way is silent twice over: the
 * intended person never gets an account, and the run reports the collision as
 * an ordinary skip. `pm-users.test.ts` refuses a duplicate for that reason.
 */
export interface PmUser {
  name: string;
  email: string;
}

export const PM_USERS: ReadonlyArray<{ name: string; email: string }> = [
  { name: "Ryan Williamson", email: "rwilliamson@tmeco.com" },
  { name: "Garrett Harman", email: "garrett@tmeco.com" },
  { name: "Rick Vera", email: "rvera@tmeco.com" },
  { name: "Matt Rivera", email: "mrivera@tmeco.com" },
  { name: "Kenny Cooper", email: "kcooper@tmeco.com" },
  { name: "Trevor Brown", email: "tbrown@tmeco.com" },
  { name: "Chris Brown", email: "cbrown@tmeco.com" },
  { name: "Justin Eli", email: "jeli@tmeco.com" },
  { name: "Mario Ruvalcaba", email: "mario@tmeco.com" },
  { name: "Alim Branham", email: "abranham@tmeco.com" },
];
