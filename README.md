# Neshy Trading · Gas shop system

A simple sales, stock and reporting system for Neshy Trading's LPG shop. It replaces the paper tally sheet, runs in any phone, tablet or laptop browser, and keeps working without internet.

## What it does

| Tab | Use it for |
|---|---|
| **Sell** | Tap the cylinder sizes (3, 5, 6, 7, 9, 14, 19 kg), pick **Workshop** or **Antiza**, pick **Cash / Card / EFT**, then record the sale. For cash, it works out the change. |
| **Today** | The daily sheet, laid out like the paper (outlet × size), with takings, kg sold and a list of every sale. You can void a mistake, print the sheet, and **capture an old paper sheet** to load past days. |
| **Stock** | Gas on hand in kg, low-stock warning, days of stock left, gas deliveries (kg, cost, supplier), stock takes, and stock for new cylinders and accessories. |
| **Cash-up** | End-of-day check: expected cash vs counted cash, card sales vs the speedpoint total, and expenses. |
| **Reports** | **Daily, weekly and monthly** figures: sales, cylinders filled, kg sold, sales by size, outlet and payment, cost of gas, gross profit, expenses, net profit, a sales-per-day chart, a comparison with the previous period, print and CSV export. |
| **More** | Prices, extra products, outlets, staff names, low-stock level, owner PIN, backup and restore. |

## First-day setup

1. Open the app and go to **More**. Check the prices, which start at R110 / R180 / R220 / R248 / R310 / R495 / R695.
2. **Set an owner PIN.** Without it, anyone can void sales or delete records.
3. Go to **Stock → Stock take** and enter how much gas is on hand today.
4. Record every delivery under **Stock → + Gas delivery**, including the cost. The profit figures depend on this.
5. If you want to load past paper sheets, use **Today → Capture paper sheet**.
6. On the shop phone or tablet, use the browser's **Add to Home Screen** option so it opens like an app.

## Important: where the data lives

All records are saved **on the device you use**, in the browser's storage. Nothing is sent to any server, and nothing is stored in this GitHub repository. This means:

- Use **one main device** at the shop for capturing sales.
- **Download a backup at least weekly** (**More → Download backup**) and keep it somewhere safe, such as Google Drive or a WhatsApp message to yourself.
- To move to a new device, open the app there and use **More → Restore**.
- Clearing the browser's data, or losing the phone, deletes the records unless you have a backup.

A shared online database, so several phones see the same data, can be added later.

## Speedpoint (card machine)

**Now:** choose **Card** on the sale, charge the amount on the speedpoint, and record the sale once it's approved. At closing, enter the speedpoint's end-of-day total under **Cash-up**. The system shows any difference against the card sales recorded.

**Later, a direct link:** with a **Yoco** machine, the system can send the amount straight to the card machine and confirm payment automatically, using Yoco's in-person payments SDK. This needs:

1. a Yoco merchant account and card machine,
2. approval for an SDK integration key, by applying through Yoco's integration application form at developer.yoco.com,
3. a small Android/iOS wrapper app, because the SDK runs inside a mobile app rather than a website.

Other providers, such as iKhokha and SnapScan, have their own developer programmes, but the steps are similar.

## Running it

It's a static site, with no build step and no server. Host it on GitHub Pages: **Settings → Pages → Deploy from branch → main / root**. You can also open it from any static host. The files are `index.html`, `styles.css`, `app.js`, `sw.js` (offline support), `manifest.json` and the icons.

## How the numbers are worked out

- **Gas stock** = deliveries + stock-take adjustments − kg in every recorded sale (voided sales are excluded).
- **Cost of gas sold** = kg sold × average cost per kg of all deliveries up to the end of the period.
- **Gross profit** = sales − cost of gas sold (− cost price of accessories sold).
- **Net profit** = gross profit − expenses.
- **Expected cash** = opening float + cash sales − expenses paid in cash.
- Every sale keeps the price it was sold at, so price changes never rewrite history.
