# Changelog

## 1.2.2

- When every account or engine is used up, the line above the message box now shows the same time as the note: the
  first reset, when the chat really carries on. It does so after a restart too. This needs Kothar 0.6.2 or later; on
  0.6.0 and 0.6.1 everything works as before.
- The note says the chat carries on a minute after that reset, as it always has, rather than "then".

## 1.2.1

- When every engine has hit its usage limit, a chat no longer moves back to one that's used up, only to fail there. It
  says so once, with the first reset, and carries on then. Kothar remembers which engines are used up after a restart.
- A turn that had already done some work is never started over when it moves twice.

## 1.2.0

- Kothar now remembers which accounts hit their limit when you quit and open it again, so it no longer switches to one
  that's still used up. Only the times are saved, never your logins or email addresses.
- On its Settings page, a long account name no longer pushes the account's switch onto a second line. Drag accounts into
  the order you want; with the keyboard, use ⌥↑ and ⌥↓.
- If a limit lifts early, say because you upgraded your plan, the account is used again as soon as one turn finishes on
  it. Before, it was skipped until the old reset time.
- If the file with your choices is damaged, Kothar no longer switches to an account you may have turned off. The Settings
  page says so, shows every account off for you to choose again, and keeps the damaged file under another name.

## 1.1.0

- Turning the extension on is enough for it to switch accounts at a usage limit. The separate **Switch automatically**
  setting is gone: it started off, so an extension that was on could still do nothing and leave a turn stopped at its
  limit while another signed-in account sat unused.
- **Then move to the next model in the list** stays, on by default, now as the extension's one setting.
- Saved settings carry over. A saved Switch automatically value, on or off, is dropped; everything else (the accounts
  to rotate through, Then move to the next model) is kept.

## 1.0.1

- Turning it on never turned Switch automatically on.

## 1.0.0

- Account switching moves out of Kothar into its own repo.
