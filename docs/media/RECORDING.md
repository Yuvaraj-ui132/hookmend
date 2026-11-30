# Demo Recording Shot List (`docs/media/demo.gif`)

- Tool & settings: Use **ScreenToGif** on Windows (`1280x720` browser window, `10-15 fps`, target `30-60s`, keep `docs/media/demo.gif` under ~`10 MB`).
- Setup before recording: Start Docker DBs, run `npm run seed`, set `ENABLE_SIMULATOR_API=true` in `.env`, start receiver/worker/API/dashboard, and sign in.
1. `0-8s`: Start on **Overview** (`/`), click **Guided Demo** (`/demo`), confirm `sim-payments` is selected, and click **Send valid event →**.
2. `8-16s`: Show the accepted baseline summary, then click **Send drifted event →** (`add_currency`) so a drifted event enters quarantine.
3. `16-24s`: Show `Quarantined groups`, or open **Quarantine** (`/quarantine`) via the sidebar and click **Review proposal** (`/proposals`).
4. `24-36s`: Click **Review proposal →** on `/demo` (or open the pending row on **Proposals** `/proposals`) to show the **Schema diff** and **Proposed schema**.
5. `36-46s`: Click **Approve schema fix** (or **Approve** in the drawer) and confirm **Approve** in the dialog (validates replay and promotes schema).
6. `46-55s`: Open **Live Feed** (`/feed`) or **Status** (`/status`) and click **↺ Refresh** to show `delivered` events (payload values stay hidden).
