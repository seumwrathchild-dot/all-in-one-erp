# All In One ERP — Unified Communication Portal

Local Node.js portal (`http://127.0.0.1:3480/`) consolidating daily communication and ERP approval queues into a single dashboard.

## Tabs
- **Top Tier** — Executive roster (`Name`, `WP Number`, `Mail Address`, `ID`) wired to WhatsApp (`@whiskeysockets/baileys`), local Outlook Classic COM, and embedded **Global Approval** drawers, with persistent done tracking.
- **Others (WP)** — Exact WhatsApp group `@mentions` and 1:1 unreplied chats via Baileys, saved contact name resolution (`Name (Number)`), collapsible chat history, inline photo viewer + lightbox, and persistent **Mark Closed**.
- **Global Approval** — Compiled 3-list view (`Approval Notification`, `Forwarded by Me`, `Forward Notification`), cleaned PDF page preview, queue + Dry Run/Live Playwright sync.
- **HRMS Approval** — Compiled 4-column table (`SL`, `Reference No`, `Type`, `Approve / Deny / Comment`) across Leave, Offday Bill, Overtime, Short Leave, and Tour queues with expandable Details drawers and queue + Dry Run/Live sync.
- **Discount** — WCRM discount approval queue with real `Will Approve` details, persistent Auto Rules, and Dry Run/Live sync.
- **Oracle** — Encrypted login + queue + Dry Run/Live Playwright sync.
- **Move Order** — WEBS move order monitor with Dry Run/Live sync.
- **Task Flow** — Two-way API integration for tasks and updates.
- **Product Quality** — Cellphone & IT quality snapshots.

## Local Setup
1. Install Node.js dependencies:
   ```powershell
   cd portal
   npm install
   ```
2. Copy `portal/.env.example` to `portal/.env` and set `TASKFLOW_API_TOKEN`.
3. Start the server (or run `portal\start_portal.bat`):
   ```powershell
   node server.js
   ```
4. Open `http://127.0.0.1:3480/` and configure logins in **Settings** (credentials are encrypted locally in `portal/data/`, which is gitignored).

## Notes
- `portal/.env`, `portal/data/` (credentials, `.secret.key`, WhatsApp session, caches), `node_modules/`, and contact spreadsheets are excluded via `.gitignore`.
- `Launching_Date_ IT_Product_based on first sales date-Final Data.xlsx` and `Release date_computer product.xlsx` are included as product launch reference data.
