# CardBrain app

CardBrain is an installable web app (Android, iPhone and desktop) that reads the alert e-mails your banks
send to Gmail, keeps a ledger in **your own** Google Sheet, and tells you which credit card to use for each spend.

- **Open the app:** https://rk630.github.io/cardbrain-app/ (try it with sample data: add `?demo=1`)
- **Set it up for yourself:** https://rk630.github.io/cardbrain-app/setup.html (about 15 minutes, on a phone)

## How it works

- The app here is public and holds no personal data. Card names, numbers, limits and statement days in this
  repository are placeholders.
- Each user has their own backend: a Google Apps Script project and Google Sheet **in their own Google account**,
  reading **their own** Gmail. The app talks to it with a private address and token that stay on the user's phone.
- Your cards are added in the app (**Settings → My cards**) and saved in your own Sheet.
- Supported banks for e-mail alerts: Axis, SBI, HDFC and ICICI.
- Updates: the app updates itself; close and reopen it to get a new version. Backend updates are installed by the
  person who shared CardBrain with you, if you allowed it in step 2 of the setup.

## Privacy

Nobody else receives your transactions, Sheet, address or token. If you allowed automatic backend updates, the
person who shares CardBrain with you can change the code that runs in your account, so only allow it if you trust
them. You can remove that access at any time at https://myaccount.google.com/permissions.
