# CardBrain app

CardBrain is an installable web app (Android, iPhone and desktop) that reads the alert e-mails your banks
send to Gmail, keeps a ledger in **your own** Google Sheet, and tells you which credit card to use for each spend.

- **Open the app:** https://rk630.github.io/cardbrain-app/ (try it with sample data: add `?demo=1`)
- **Set it up for yourself:** https://rk630.github.io/cardbrain-app/setup.html (about 15 minutes, on a phone)

## How it works

- Sign in with Google in the app. Your phone reads the bank alert e-mails in **your** Gmail directly from Google.
- Your transactions stay **on your phone**, with a backup in a hidden CardBrain folder in **your own** Google Drive.
  There is no CardBrain server or database.
- Add your cards in **Settings → My cards**. Card names, numbers, limits and statement days in this repository are
  placeholders.
- Supported banks for e-mail alerts: Axis, SBI, HDFC and ICICI.
- The app updates itself: close and reopen it to get a new version.

## Privacy

Nobody else receives your e-mails or transactions. CardBrain only reads alert e-mails from the supported banks.
You can remove its access at any time at https://myaccount.google.com/permissions.
