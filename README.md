# 09R3.github.io

Field operations software for the Kern County Water Agency / Cross Valley Canal.
This repo holds two apps; this README covers **WaterMark**.

---

# WaterMark

A mobile-first PWA (`watermark/`) that field operators use on phones and tablets
to record readings, log maintenance, and monitor plants in real time. It is the
data-entry side of the system — everything it captures lands in a shared
PostgreSQL database (`waterops`).

## How it fits together

```
 phone / tablet / desktop browser
        │  (installable PWA, works offline)
        ▼
 watermark/public/         static front end — no build step, no framework
   index.html              every screen, as hidden divs
   app.js                  screens, forms, offline queue, reports
   scada.js                SCADA dashboard (charts, live stream)
   style.css               theming (dark default, light option)
   sw.js                   service worker: app-shell + API cache
        │  fetch / SSE
        ▼
 watermark/server.js       single-file Express API (~199 routes)
        ├── PostgreSQL      all operational records
        ├── InfluxDB        SCADA tag history + live values
        └── /uploads        photos, invoices, label/SDS PDFs
```

There is **no build step**. The front end is plain HTML/CSS/JS served straight
from `watermark/public/`, so a change is live on reload. `server.js` is a single
Express file holding every endpoint, the schema bootstrap, and auth.

## Architecture notes

**No framework.** Screens are `<div>`s in one `index.html`, shown and hidden by
`showScreen()`. Lists and forms are built as HTML strings and injected with
`innerHTML` — always escaped through `escHtml()`.

**Schema bootstrap.** There is no migration runner. Tables and columns are
created at boot with `CREATE TABLE IF NOT EXISTS` and
`ALTER TABLE ... ADD COLUMN IF NOT EXISTS` at the top of `server.js`, so a
deploy self-applies on restart.

**Offline first.** Operators frequently work with no signal. Saves that fail are
written to IndexedDB (`watermark-offline`) and replayed when the connection
returns; the dashboard shows a pending-sync card with the queued count. The
service worker caches the app shell plus successful API `GET`s.

**Auth.** Session cookie (`fo_session`), bcrypt passwords, per-role gating.
Roles: `admin`, `supervisor`, `water-planner` (all supervisor-level), plus
`operator`, `systems-operator`, `heavy-equipment-operator`, `pump-tech`,
`elec-tech`. UI gating is always mirrored by a server-side check.

## What's in it

**Readings** — the core daily work. Pumping plants (hours, kWh, air
compressors), wells, canal structures, vehicles/heavy equipment (odometer and
engine hours), KF monthly depth-to-water, ponds (staff gauges and gate flows),
and well runs (DWR, KCWA piezometers, and the Kern Fan purge program with its
EC/pH meter calibration logs). Each item expands to a form, saves individually,
and shows status at a glance plus history and notes.

**Pumping plant save check** — before a plant section saves, the server checks
each reading against that meter's history
(`POST /api/readings/pumping-plant/check`, read-only):

- It went backwards from the reading before it. When the entry is for an
  earlier time, it is also checked against the reading after it.
- An hour meter (pumps, air compressors) gained more hours than have passed
  since its last reading.
- A kWh meter jumped more than 3× the most it has used in a day over its
  recent readings (`PP_CHECK_KWH_FACTOR`; needs 4+ reading periods, and at
  least 100 kWh). It compares against the most, not the usual, so a plant
  starting up after sitting idle isn't flagged; a slipped digit is.

If anything is flagged, a popup lists it with **Edit Readings** and **Save
Anyway**:

- **Edit Readings** saves nothing. It highlights each flagged row with the
  message under it and puts the cursor on the first one. The flag clears as
  soon as that reading is changed; then press Save again.
- If nothing is flagged, the section saves exactly as before.
- Offline, or if the check doesn't answer within 8 s, the screen falls back
  to comparing with the Prev column (went backwards only).

**Maintenance** — vehicle, equipment and building maintenance records, well /
building / equipment / canal / dirt-work issue tracking, PM records and
checklists, and equipment swaps. Records carry status (open → in progress →
resolved), cost, PO number, and photo/invoice attachments.

**Wells PM** (Maintenance Log → PM Records → Wells) is Procedure A-45 Well Site
Electrical Maintenance as a checklist, one row per operational well (the same
list and areas as Well Readings):
- Dot + badge: green with the date of the last PM if it was within 182 days
  (semi-annual), yellow otherwise ("No PM" if never done).
- Opening a well fills Date, Time and Operator (your initials). The header
  shows Equipment No (common name), Location (state well number), Task, WO
  Type and Assigned To. Closing Meter is optional and shows the well's last
  hour reading as a guide.
- WO Notes shows the last five notes from earlier PMs on that well; new notes
  go in the box at the bottom.
- Each "Initial" on the paper form is a checkbox. Labor and Parts are left out.
  The torque and 40 °C correction tables open under steps 11 and 15.
- Step 15 has megger boxes (MΩ): six buss/phase readings (minimum 100 MΩ as
  read) and motor & feeder A/B/C-to-ground with a temperature (minimum 5 MΩ
  after the correction multiplier, interpolated from the table). Each box shows
  the well's previous reading and its date; low readings are flagged in red.
- Saving needs at least one step checked or a note (checked on the server too).
  Works offline (queued). History lists the well's PMs; View shows the full
  checklist read-only.
- Stored in `pm_records` (`pm_type = 'wells'`, plus `well_id` and
  `closing_meter`); `checklist` is `{ operator, items, megger }`. Endpoints:
  `GET /api/pm-records/wells`, `GET /api/pm-records/wells/:wellId`,
  `POST /api/pm-records/wells`.

**Dirt Work** (Maintenance Log → Dirt Work) logs washouts and grading / berm
work on the canal. It opens on a Map / List chooser.
- **Map** — same layout as Pesticides → Map. It centres on your location.
  The range buttons at the top (7d / 30d / 6 mo / Year / All / Custom) only
  filter *repaired* entries; anything still open always shows. Open entries are
  red, repaired ones green; Urgent points are drawn larger.
  - **Point** — tap the spot (or My Spot to use GPS). **Outline** — tap the
    corners, then tap the first corner or Add Details. Undo Point / Redo /
    Cancel while drawing.
  - **Add Details** — date and time (default now), Reported By (your name),
    Severity (Low / Medium / High / Urgent), Work Type (Washout, Grading/Berm
    Work, Other), Pool 1–8 (required), description, and photos from the
    camera or the photo library. Save or Discard.
  - **History** — the entries in the range with their descriptions; tap one to
    zoom to it.
- **List** — every entry grouped by pool, open first. Filter Open / Repaired /
  All. Expand an entry for its details and photos, a Map button (popup showing
  just that entry), Assigned To, and **Mark Repaired** with an optional repair
  note and an optional after photo. Repairs record who and when; whoever marked
  it (or a supervisor) can Reopen it. The creator or a supervisor can edit the
  pool / type / severity / description or delete it.
- **Offline** — new entries, repairs and their photos are kept on the phone
  (IndexedDB `watermark-dirt`) and upload when the connection returns; the
  chip by the range buttons shows how many are waiting. Each new entry carries
  a `client_id` so a retried upload never makes a duplicate.
- Stored in `dirt_work_issues` (new columns `client_id`, `severity`,
  `reported_time`, `reported_by`, `geometry` (GeoJSON Point/Polygon),
  `resolved_by`); photos in `maintenance_attachments` (`file_type` `photo` or
  `after_photo`). Older fields — In Progress, Action Taken, PO, Cost, Location
  Notes — are no longer shown but kept. Endpoints: `GET/POST /api/dirt-work`,
  `PATCH/DELETE /api/dirt-work/:id`, `POST /api/dirt-work/:id/repair`,
  `POST /api/dirt-work/:id/reopen`.

**SCADA dashboard** — live plant data from InfluxDB over SSE. Plant overview
cards with pump counts, sensor levels and computed flow; per-plant detail with
sensor tiles, pump cards and trend charts; multi-tag trends; pump run-hour and
reverse-flow totals; and power monitoring. Charts support drag-select statistics
(high, low, difference, standard deviation).

**SCADA Alarms** (SCADA Dashboard → Alarms tab; settings in Settings → Admin →
SCADA Alarms) send Pushover messages when a plant needs attention:
- **Set points** — one collapsible section per pumping plant (1–7) with the A
  and B side Forebay, Trash Rack and Afterbay levels (high and low), building
  temp (high only), A-side Air Pressure (high and low), and any named
  Overview reading from `overviewRows` in `scada-config.json` (PP 7A's
  Downstream Level as **CAWELO**, high and low), each next to its
  live value (red when past an enabled set point). 0 or blank turns an alarm
  off. Any user with SCADA access can change them; each change records who
  (`scada_alarms`). Save is per plant.
- **When an alarm fires** — the server checks the live values every 5 s. A
  number alarm fires once the reading has stayed at or above its high set
  point (or at or below its low one) for 1 minute; a reading that drops back
  restarts the minute, and missing data (nothing for 5 min) neither raises nor
  clears anything. Every pump's `MTR.Cntrl.Fail` and each side's `Skid.Fail`
  alarm as soon as they turn true. An alarm stays open until its condition
  clears; it won't fire again until then.
- **Door Intrusion** — each side's `<site>.DoorIntrusion.State` (false/0 =
  door open). One **armed hours** range for every plant, every day (Pacific),
  set in the card above the plant sections by anyone with SCADA access (both
  blank = off; a range can run past midnight; the same start and end = all
  day). While armed, a door opening, or one still open when the armed hours
  start, alarms at once. It latches: it stays active and keeps paging until
  acknowledged, even if the door is shut again; it clears once acknowledged
  and the door is closed (or the armed hours are over). Each plant section
  shows each side's door as Open (red) / Closed. Stored in `app_settings`
  `scada_door_schedule`; `PUT /api/scada/alarms/door-schedule`.
- **Lost Communication** (on/off and minutes in Settings, default on at 15
  min) — fires when a plant side (1A, 1B …) has sent no data on any of its
  alarm tags for that long. If every plant goes quiet at once (InfluxDB or the
  PLC pollers down, or the InfluxDB query failing), one "All plants" alarm is
  sent instead of a dozen (single-side alarms already open stay open). When
  that outage ends, sides still silent get a 2-minute grace period before
  their own alarms, since the pollers come back a few seconds apart. A side
  that is already silent when the server starts alarms that many minutes
  after the restart. It clears as soon as data comes back.
- **Acknowledging** happens in WaterMark only (anyone with SCADA access; who
  and when is saved). Pushover's own acknowledge feature is not used. Messages
  go out at Pushover priority 1 (high), which skips the person's Pushover quiet
  hours.
- **Call order** — step 1 gets the alarm at once; each next step is called
  after its wait (minutes) if no one has acknowledged it, and everyone before
  it gets the alarm again; after the last step it can repeat to everyone every
  N minutes (0 = don't). Paging stops when the alarm is acknowledged or clears.
- **Settings** (supervisor / admin): an on/off switch (off still logs alarms on
  the tab, but sends nothing — alarms raised while off are never paged later),
  the Pushover app token (or `PUSHOVER_APP_TOKEN` in `.env`, which takes
  priority), an optional WaterMark address added to each message as a link,
  the Pushover accounts (nickname, user or group key, optional device, with
  Send Test), the call order (reorder with the arrows; each step after the
  first has its own wait in minutes, which stays with its position), and the
  lost communication switch and minutes.
- The tab lists open / unacknowledged alarms (Acknowledge, Acknowledge All),
  then **Today's alarms** (since midnight Pacific) with who was messaged, any
  Pushover error, and who acknowledged. Below that, **Alarm history by plant**:
  PP 1–7 tabs; tapping one lists every alarm from that plant (both sides),
  newest first, 50 at a time with Load more
  (`GET /api/scada/alarms/history?plant=N&before=<history_id>`); tapping it
  again hides it. The Alarms tab shows a red count of unacknowledged alarms.
- Stored in `scada_alarms` (set points) and `scada_history` (one row per alarm:
  times, value, set point, acknowledgement, and a `notifications` log);
  settings in `app_settings` `scada_alarm_settings` / `scada_pushover_token`.
  Endpoints: `GET /api/scada/alarms`, `PUT /api/scada/alarms/setpoints`,
  `POST /api/scada/alarms/:id/ack` (`all` for every one),
  `GET/PUT /api/settings/scada-alarms`, `POST /api/settings/scada-alarms/test`.
- Troubleshooting: the server (not the phone) has to reach
  `https://api.pushover.net`. A failed Send Test names the cause (DNS, refused,
  timed out, untrusted certificate). Outbound lookups prefer IPv4. To test from
  the server: `docker exec watermark-beta node -e "fetch('https://api.pushover.net/1/messages.json',{method:'POST'}).then(r=>console.log('OK',r.status)).catch(e=>console.log('FAIL',e.cause||e))"`
  — `OK 400` means it got through.

Flow steps (A plants): each overview card shows **Current Step** from
`<site>.Skid.Seq` (0 = no step). The plant page has a **Steps** section under
Sensors with Step 1–5, each showing its flow (`Skid.Flw2`–`Skid.Flw6`), the
active step highlighted, and how long each step was active over the section's
range (starts as the Overview's range; `/api/scada/steps` samples Seq onto a
grid, carrying the last value forward). Tapping a step charts when it was
active (a shaded band from the `Skid.Seq` history), and the stats under any
chart give on/off series as time on and % of the span.

Trends groups the chips into collapsible **Sensors**, **Steps** and **Pumps**
sections (open/closed is remembered; each shows how many are selected). Steps
can be overlaid on sensors and pumps — up to 8 series at once.

**Reports** — vehicle mileage and last service, KF completion, maintenance
issues, PM grids, piezometers, canal readings (daily, and monthly per turnout
like the CVC turnout sheets), pond levels, well readings and pumping plant meter
usage.

**Summary** (Reports → Summary, supervisor level) has a **Daily** and a
**Monthly** tab. The Daily tab is one page per day: canal readings, staff gauges, well readings, water order vs what was read,
and pump hours per plant, with anything out of the ordinary listed at the top.

A **Hide flags** switch next to the Daily / Monthly tabs hides the flag
warnings on both tabs: the "to check" list, the ⚠ lines and highlights, the
"Flagged on more than one day" chips and the limits note. Every reading still
shows. CSV, Excel and PDF exports follow the switch: CSV and Excel also drop
the Check columns, and Monthly Excel drops the Flags sheet (the Excel endpoints
take `hide_flags=1`). The switch is remembered on that device
(`localStorage` `wm.ds.hideFlags`).

- The server saves the day's report at **3:30 PM** (adjustable) and a
  **final** copy just after midnight (`daily_summaries`; a one-minute timer in
  `server.js`). Until midnight the report shows the latest readings with
  anything added or changed after 3:30 marked, and readings deleted after 3:30
  listed.
- A final day notes if readings on it were edited in the database since. A
  supervisor can then tap **Refresh Numbers** to rebuild it from the database
  as it is now; each refresh is logged in the report (and its exports) as
  "Numbers changed — report refreshed {date} by {name} ({n} rows changed)"
  (`daily_summaries.refreshes`).
- Totalizer check (canal turnouts and wells): AF since the previous reading vs
  what the CFS implies (average of the two readings' CFS × hours ÷ 12.1).
  Flagged if it went backwards, or is off by more than 25% and 1 AF. No
  estimate when the previous reading is more than 7 days back.
- Staff gauges: flagged above their max gauge, or more than 1 ft from the
  previous reading.
- Water order vs read: each order line is linked to the canal structure(s)
  that carry it (**Link Turnouts** in the report; stored in `app_settings`
  `water_order_structure_links`). Only lines on that day's order are listed
  (a CFS entered; 0 counts, so a line ordered off but still flowing shows up).
  The latest CFS read that day at the linked structures is compared with the
  ordered CFS; flagged beyond max(5 cfs, 10%).
- Pumping plants: pump hours that day and the Pumping Plant report's meter
  checks (backwards, over 24 h/day, unusually high).
- The limits above and the save time are set in **Settings → Admin → Summary
  Settings** (`app_settings` `summary_settings`; defaults are `DS_DEFAULTS` in
  `server.js`). Each day's copy keeps the limits it was built with, so changing
  a limit doesn't rewrite finished days until they're refreshed. Export: CSV /
  Excel (one sheet per section) / PDF (one page).

The **Monthly** tab covers a month (up to today for the current one):

- Every flag of the month, grouped by day — from each day's final copy
  (refreshed copies included), or built from the readings for days not
  finished yet — plus the plants' pump meter checks for the month, and a list
  of anything flagged on more than one day.
- Monthly totals: AF per canal turnout / turn-in (midnight to midnight, same
  math as Canal Monthly), AF per well (totalizer change, estimated between
  readings at the ends) and pump hours per plant.
- Staff gauge ranges: low, high and last level per pond / outlet, and how many
  days it read above its max gauge.
- Export: CSV / Excel (Flags, Canal AF, Wells AF, Pump Hours, Staff Gauges) /
  PDF.

**Pumping Plant report** (Reports → Pumping Plant) shows what each plant's
meters used over a range — pump hours, air compressor hours, PG&E kWh and power
monitor kWh — laid out like the SCADA dashboard: plant pills, quick ranges
(**24 Hours**, **1 Week**, **Month** with a month picker, **Custom** dates), a
bar graph of hours run per pump with the plant total, a "use per day" graph for
up to 8 picked pieces of equipment, and a table with CSV / Excel / PDF export.

- The meters only count up, so usage is the change in the meter. The meter is
  taken as a straight line between readings, which lets a month run midnight to
  midnight even though nobody reads at midnight; consecutive months add up. A
  start or end value marked ≈ is estimated between the readings either side.
  Nothing is extrapolated past the first or last reading.
- 24 Hours and 1 Week end at the plant's **latest reading**, not the clock, so a
  daily round always covers a full day. A meter read within 3 hours of that
  reading gets a window ending at its own reading.
- Use per day is the average rate between consecutive readings, so a missed
  weekend shows as three days at the average rather than one 72-hour spike.
  Readings less than 2 hours apart are treated as a correction, not a rate.
- Spare pumps are left out, as on the Pumping Plant screen. The calculation is
  `buildPumpingPlantReport()` in `server.js`, shared by the screen and the
  Excel export.
- **Air Compressors**, **PG&E** and **Power Monitors** pills (ahead of the plant
  pills) show that one kind of meter across every plant, with the same ranges —
  a quick way to spot a bad reading. A meter read within 12 hours of the latest
  reading of that type gets its own window end.
- The **Check** column (screen and all exports, plant and type views) flags a
  meter that went backwards, an hour meter over 24 h/day, a reading period over
  4× the meter's own typical use, and a meter with no readings in the range.
  The climb back after a low reading isn't flagged a second time. See
  `ppIssues()` in `server.js`.
Pond Reports opens on **Pioneer Daily Readings**: eleven head gates with the CFS
read that day, the time and the operator. Each row totals one or more sources —
pond gates or canal structures — defined in `PIONEER_ROWS` in `server.js`, which
is also where to correct an id if a row reads blank or warns that a source was
not found.
Every report exports to CSV, Excel or PDF.

**Charts** — lookup tables and calculators used in the field: overpour weirs,
gate discharge, pressure, open air, P-11, the RRB T.O. and Pioneer Inlet
sharp-crested weir charts, and the RTO 1 (Jaspar) and RTO 2 (Corps of Engineers,
1981) river turn-out gate charts. The RTO calculators take head (ft) and gate
opening (in) and interpolate between chart cells; RTO 1's heads from 7.0 ft up
are flagged as estimated, as on the source chart, and its blank high-head cells
for large openings read as beyond the chart rather than being extrapolated.

**Safety** — safety meetings with drawn-signature sign-in sheets, and JHAs
(Job Hazard Analysis) built from templates, signed on-device and exported to PDF.

**Pesticides** — product list with label and SDS PDFs, usage logging,
application locations, a treatment checklist, and monthly reporting.

**Pesticides → Map** — a map of where product has been sprayed, so the gaps
show what still needs doing. After spraying, the operator draws the area:
**Outline** (tap the corners, tap the first point to close), **Trace** (drag a
finger around it) or **Canal Strip** (tap along the bank; buffered by the
sprayed width). **Add My Spot** drops a point at the phone's GPS position.
The details sheet takes date/time, product (from the Products list), rate,
applicator (defaults to the signed-in user), target, re-entry hours, watered
in (only for products that need it) and notes, and warns when the new area
overlaps one sprayed in the last 30 days.

- Colours: Roundup yellow, Cleantraxx blue then green once watered in, PCQ
  purple; any other product gets its own colour. `pesticides.map_color` and
  `pesticides.needs_watering_in` override these per product (set in SQL).
  Areas fade after 7 and 30 days; a red dashed outline means the re-entry
  interval hasn't passed.
- Range buttons (7d / 30d / 6 mo / Year / All / Custom from–to dates) and a
  Products filter pick what's shown; History lists the areas with acres and
  zooms to one. Export / Import GeoJSON for GIS.
- **Mark All Watered In** (supervisors only, under the map; enforced by
  `POST /api/spray-areas/watered-in`): after rain, marks every area of a
  product that needs watering in (Cleantraxx, or `needs_watering_in`) as
  watered in — all dates, not just the range shown; future-dated areas are
  left alone.
- Works with no signal: areas are kept on the device and sync when back online
  (`PUT` / `DELETE /api/spray-areas/:id`, `GET /api/spray-areas?since=`); the
  chip at the top shows Synced / waiting / failed. Newer edits win.
- The person who drew an area, or a supervisor, can change or delete it
  (enforced in the endpoints); everyone else sees it read-only. Deletes are
  soft (`deleted_at`) so other devices drop the area too.
- Kept separate from the Usage log. Stored in `spray_applications` (PostGIS
  MultiPolygon); `spray_applications_v` adds acres for Excel/ODBC reporting.
  Turf (`/vendor/turf.min.js`) does the on-device acreage, strips and overlap
  check.

**Water orders** — the Cross Valley Canal water order sheet. Supervisors enter
the CFS, time of change and comments for each inflow and outflow line for a
given date (including future dates) under Settings → Widgets → Water Orders.

The dashboard widget's day starts at 07:00 Pacific, not midnight, so an order
entered the evening before appears when the work day starts. It shows that day's
DWR Order and then only the lines that moved since
the last order, grouped under Inflow and Outflow — signed, so 50 → 25 reads
as `-25`. The Wells line is left out: it is calculated live from Running Wells,
not ordered, so it has no fair comparison with a past order. The
baseline is the most recent *earlier* order that has lines, not literally
yesterday, since orders are not entered every day. A blank line counts as zero,
so going from 50 to blank is a real `-50`; two blanks are not a change. The card
reads `N/A` when no order has been entered for the date, `No Changes` when
nothing moved, and `No Previous Order` when there is nothing to compare against;
it lists the first six changes and counts the rest.

Tapping the widget opens the full order: Estimated Pumping Plant Operations on
the left, every changed turnout on the right, and the full inflow and outflow
sheet below, laid out like the paper form. Any line taps through to its history.
Arrows either side of the date step to the previous and next date that has an
order — not the next calendar day — so the orders that exist can be walked
without landing on empty days in between. They are disabled at either end.

A save with nothing filled in leaves an order row with no lines. Those days
count as nothing entered rather than as every turnout dropping to zero, and the
day arrows step over them.

The Wells (Total Recovery) inflow line is not entered — it is computed from the
Running Wells setting (running wells in Pools 1–6 that are on, plus the per-pool
extras) and is always current, so a future-dated order shows present recovery
rather than a forecast. Tapping that line opens the Running Wells list.

DWR Order is the CA Aqueduct inflow; when that is zero or blank and water is
going back to the aqueduct instead, the widget shows the CA Aqueduct - Reverse
figure marked `(rev)`.

The **Estimated Pumping Plant Operations** block (PP 1–6, 6B, 7) is calculated,
not entered. The canal is a chain of pools and each plant lifts into the next
one, so a plant carries everything taken out of the pools below it less
everything added into them: `PP n = Σ(outflows from pools > n) − Σ(inflows into
pools > n)`. Pool 7 is the exception — PP 6B carries only its own two lines and
PP 6A carries the rest of pool 7 plus whatever PP 7 lifts. Each line's pool is
set in `WATER_ORDER_INFLOW` / `WATER_ORDER_OUTFLOW` in `server.js`, and the
wells recovery is split by each well's `discharge_pool` so it is credited to the
plant filling that reach.

A printed order sheet can be imported: **Settings → Water Orders → Import from
PDF** opens a chooser that takes the file three ways — drop it on the zone, paste
it with Ctrl+V, or click to browse — then reads page 1 and fills the form. It never saves — the supervisor checks the
values and presses Save, and the banner reports how many lines were filled plus
any label it could not place. If the PDF's date differs from the selected date,
the date is switched to the PDF's. Lines absent from the sheet are cleared, and
the Wells line is skipped since it is derived.

**No Changes** (next to Import from PDF) fills the form for the selected date
with the most recent saved order before it — normally the day before — for days
the order doesn't change. CFS and comments carry over; time of change is
cleared. If the copy is older than the day before, the banner says which date it
came from. Like the import it never saves; check the values and press Save
(`GET /api/water-orders/previous?date=`).

Both the order view and the entry form group their lines under a **Pool** heading
wherever the reach changes, mirroring the left margin of the order sheet, and the
Wells line shows its per-pool split beneath the total.

Refill is the one outflow line excluded from Total Outflow — it stays in the
canal rather than being delivered — so a refill day shows inflow above outflow.

Tapping any line name — or either total — in the order opens that line's history
across past orders: a bar chart of the last 7 and a scrollable list of the last
30, with the time of change and comments recorded each day. Historical inflow
totals use `water_orders.wells_cfs`, a snapshot of the computed wells figure
taken when the order is saved; orders saved before that column existed show
their total without it.

**HR** — time-off requests and a charge-code reference with a split calculator
that breaks hours across codes to the nearest quarter hour.

Time off requests open an email addressed to the people picked in **Settings →
Admin → Time Off Settings** (any supervisor-level user can change the list;
only active supervisors and admins with an email on their user account can be
picked). Stored as user ids in `app_settings` key `time_off_recipients`; no
addresses are kept in the code. With nobody picked, the email opens with the
To line blank.

The Breakdown tab leads with the **Field Staff Time Charging Guide** (updated
Oct 21, 2026), shown as Charge Code | % of Time | Hours with the guide's rules
as a footnote:

- **Water Level Monitoring** splits by district and uses the Feb & Oct (Kern
  Fan) column in February and October, the other column the rest of the year;
  either can be picked by hand. Built in as `CHARGE_GUIDE` in `app.js`.
- **Sounder Calibration & Repair** is an ordinary breakdown (editable in
  Settings). On the first start after the update, `applyChargeGuideOnce()` in
  `server.js` sets the existing "sounder" breakdown to the guide's codes and
  order — or adds one if none exists, or skips if more than one matches — and
  records that in `app_settings` (`charge_guide_2026_10_21`) so it never runs
  again and later edits stand.
- **Water Quality Sampling (Purge Pump)** is a reference list of which code goes
  with which wells; there's no hours math. Also in `CHARGE_GUIDE`.

When the guide is reissued, update `CHARGE_GUIDE` (and, for the sounder split,
either edit it in Settings or add a new one-time key in `server.js`).

**Tools & admin** — user management, SCADA access control, GPS location and pond
GPS pickers, an EXIF reader, a SCADA scaling tester, bug reporting, and a global
search across wells, vehicles, piezometers and structures.

## Running it

```bash
cd watermark
npm install
node server.js          # serves the API and public/ on PORT (default 4000)
```

Configuration is via environment variables (`.env`):

| Variable | Purpose |
|----------|---------|
| `DB_HOST` `DB_PORT` `DB_NAME` `DB_USER` `DB_PASSWORD` | PostgreSQL connection |
| `INFLUX_URL` `INFLUX_TOKEN` `INFLUX_ORG` `INFLUX_BUCKET` | SCADA history + live tags |
| `PORT` | HTTP port (defaults to 4000; deployed on 3067, beta on 3066) |

SCADA plant/tag layout lives in `watermark/scada-config.json`, so sites, pumps
and sensors can change without touching code. A site's `overviewRows` adds
named readings to its Overview card under FB / TR / AB — PP 7A shows its
Downstream Level (`DSLvl`) as **CAWELO**:
`"overviewRows": [{ "label": "CAWELO", "sensor": "DSLvl" }]`. The sensor must be
one the site reads (its `sensors`, or `defaultSensors`).

Timestamps are stored as naive local (Pacific) date + time columns; the pool
sets `timezone = 'America/Los_Angeles'` on every connection so interval maths
against `NOW()` behaves.

## Conventions

Contributor rules — UI/UX standards, version bumping, branch policy and the
full database schema — live in [`CLAUDE.md`](CLAUDE.md). The short version:

- **Branches:** WaterMark work goes to `Watermark-beta`; never push to `main`.
- **Version bump:** every change to `watermark/` bumps the version in
  `public/index.html` (two places) **and** the cache name in `public/sw.js`.
  They must match — the cache name is what invalidates the service worker.

---

## WaterMark — Ponds Screen Saving

- Each pond / river outlet card has **one Save button** at the bottom
  (`Save Pond 1`) that saves every gate and canal inflow on the card in one
  transaction (`POST /api/readings/ponds`). The **Staff Gauge** keeps its own
  Save, since it's sometimes read from a different spot.
- A gate with nothing entered is saved as **closed**: opening (or weir
  overpour) 0 and flow 0. A blank flow with a 0 opening is also saved as 0.
  A canal inflow left blank is skipped, not zeroed — it's a metered turnout
  and a made-up 0 would throw off the canal reports.
- **Total Outflow** at the bottom of the card adds the outflow gates only
  (pond → pond gates leaving that pond, and every gate on a river outlet);
  canal inflows and gates on canal connections are left out. Under it is the
  **previous day's** total: the last day before today with outflow readings,
  each gate's last reading that day, a gate not read that day counting 0
  (`GET /api/ponds/prev-outflow`).

## WaterMark — Ponds Screen Sort Order

The ponds screen is ordered entirely by `sort_order` columns in the database.
Update these values directly in SQL to control the display order.

| Level | Table | Column | Controls |
|-------|-------|--------|----------|
| 1 — Section | `pond_locations` | `sort_order` | Order of location sections (e.g. Pioneer North, Pioneer South) |
| 2 — Card | `ponds` / `river_outlets` | `sort_order` | Order of pond/outlet cards within a section |
| 3 — Connection | `pond_connections` | `sort_order` | Order of connection rows within a card |
| 4 — Gate | `pond_gates` | `sort_order` | Order of gate rows within a connection |

All `sort_order` columns default to `0`. Rows with the same value sort in undefined order,
so use unique integers (1, 2, 3…) for anything that needs a guaranteed sequence.

### Example

```sql
-- Reorder location sections
UPDATE pond_locations SET sort_order = 1 WHERE name = 'Pioneer North';
UPDATE pond_locations SET sort_order = 2 WHERE name = 'Pioneer South';

-- Reorder pond/outlet cards within a section
UPDATE ponds        SET sort_order = 1 WHERE name = 'East Pond';
UPDATE ponds        SET sort_order = 2 WHERE name = 'West Pond';
UPDATE river_outlets SET sort_order = 3 WHERE name = 'Basin 9';

-- Reorder connections within a card
UPDATE pond_connections SET sort_order = 1 WHERE connection_id = 5;

-- Reorder gates within a connection
UPDATE pond_gates SET sort_order = 1 WHERE gate_id = 12;
```

### Staff gauge maximum and retiring a pond

`max_gauge` is editable in the app: **Settings → Staff Gauges** (supervisor and
admin only) lists every pond and river outlet grouped by location and saves
straight to the `max_gauge` column. `active` is still SQL-only.

| Column | Table | Effect |
|--------|-------|--------|
| `max_gauge` | `ponds`, `river_outlets` | `NUMERIC`. When set, the reading form shows `Max: 12.50 ft` under the **Staff Gauge** label. Leave `NULL` to show nothing. |
| `active` | `ponds` | `BOOLEAN DEFAULT TRUE`. Set `FALSE` to drop the pond off the Ponds reading screen without deleting it or its history. |

```sql
-- Staff gauge ceiling (or use Settings → Staff Gauges)
UPDATE ponds         SET max_gauge = 12.50 WHERE name = 'East Pond';
UPDATE river_outlets SET max_gauge = 15.75 WHERE name = 'Basin 9';

-- Retire a pond from the reading list (history is kept)
UPDATE ponds SET active = FALSE WHERE name = 'Retired Pond';
UPDATE ponds SET active = TRUE  WHERE name = 'Retired Pond';   -- bring it back
```

`active` is filtered as `IS NOT FALSE`, so a pond whose `active` is `NULL`
still appears — losing a pond off the reading screen is worse than showing a
retired one. `river_outlets` already had its own `active` column and is
unchanged (it filters on `= true`).

Scope: `active` hides the pond from the **Ponds reading screen only**. It still
appears in the ponds report, the polygon map and the GPS picker, so history
stays reachable and the pond can still be configured.

---

## WaterMark — Canal Readings Order and Retirement

The Canal Readings screen is ordered by `canal_structures.sort_order`, then by
`structure_id` as a tiebreak. Both columns are set in SQL; there is no admin UI.

Structures left at the default `sort_order = 0` keep the order they have always
had (insertion order), so you can number only the ones you care about and leave
the rest alone.

```sql
-- Put the list in the order operators actually walk it
UPDATE canal_structures SET sort_order = 1 WHERE structure_name = 'Pioneer Inlet';
UPDATE canal_structures SET sort_order = 2 WHERE structure_name = 'RRB Turnout No. 1';
UPDATE canal_structures SET sort_order = 3 WHERE structure_name = 'Strand Siphons';

-- Retire a structure: it disappears from Canal Readings, history is untouched
UPDATE canal_structures SET in_service = FALSE WHERE structure_name = 'Old Gate';
UPDATE canal_structures SET in_service = TRUE  WHERE structure_name = 'Old Gate';
```

The screen splits the list into **Inflow** and **Outflow** sections by
`flow_direction` (`inflow`, `outflow`, `both`, or null — `both` appears in each),
and `sort_order` applies within each section.

### Retiring a structure

`in_service = FALSE` hides a structure from the Canal Readings screen. Its rows
in `readings_canal` are untouched and still appear in the Canal report, so the
history stays reachable.

Two things to know:

- The filter is `in_service = true`, so a row where `in_service` is **NULL** is
  hidden too. If a structure is unexpectedly missing from the screen, check with
  `SELECT structure_name, in_service FROM canal_structures WHERE in_service IS NOT TRUE;`
- `/api/canal-structures` also fills the Canal report's Daily turnout dropdown,
  so a retired structure drops out of it. Its readings still show under "All
  turnouts / turn-ins", and the API still accepts its `structure_id` directly,
  but you cannot pick it by name there. The **Monthly** tab's picker does offer
  a retired structure for any month in which it has readings.

### Editing a canal reading (History → ✎)

The canal History popup (Canal Readings screen and Ponds screen) has an edit
button (✎) beside delete. It opens **Edit Reading** with the reading's fields
filled in: date, time, flow, totalizer, gate, head, derived flow and notes.

- **Who:** water planners, supervisors and admins can edit any reading at any
  time. Other roles can edit only their own readings, within 24 hours of the
  reading's date/time; after that the button disappears. The server checks the
  same rule (`GET`/`PUT /api/canal-readings/:id`), so hiding the button isn't
  the only control.
- **Totalizer:** the operator's `totalizer_reading_af` is never changed. A new
  number is saved in `adjusted_af` (which every report already uses in its
  place). Entering the operator's original number removes the adjustment.
- **Tracking:** `adjusted_by` (username), `adjusted_date` and `adjusted_time`
  are shown read-only and set by the server from the session and its clock.
  The **Adjustment Note** is prefilled with the previous reading (date, time,
  who entered it, every value that was filled in) and needs a reason added
  after "Reason:" before it will save. Each edit is appended to
  `adjusted_note` with a timestamp and name, so the full trail is kept.
  Saving with nothing changed is refused.
- History marks an adjusted totalizer with **adj.** and shows "Edited {date}
  by {name}" under the reading; tap it to read the trail.

### Canal report — Monthly tab

Reports → Canal Readings has two tabs. **Daily** is the original date-range
report. **Monthly** lays out one table per turnout / turn-in like the monthly
CVC turnout sheets: pick a month and tick any number of turnouts (All / None
buttons; the selection is remembered on that device). **If Read** selects just
the turnouts with a reading between the 1st and the last day of the selected
month and clears the rest (`read_in_month` from
`/api/reports/canal/monthly/structures`).

One row per day, from the last day of the previous month (the starting point)
to the end of the month — or to today for the current month. A finished month
also shows the 1st of the next month at the bottom, for reference. The report answers
how much water went through each turnout **midnight to midnight**:

| Column | Source |
|--------|--------|
| Date / Time Value | The day, and the time of the reading shown for it (24-hour, e.g. `0948`) |
| Observed Reading | `totalizer_reading_af`, or a supervisor's correction (`adjusted_af`) |
| Adjusted Midnight Reading | The meter at the midnight that **ends** the day, from the readings either side |
| AF / Day | That midnight minus the previous one: the water used that day |
| CFS / Day | AF / Day ÷ 1.9835 (the same volume in cfs-days) |
| Flow Rate | `instantaneous_flow_cfs` |
| Note | Every note entered that day |

- **Midnight reading:** the totalizer is a straight line between readings. 24 AF
  at 10 AM and 48 AF at 10 AM the next day gives 24 + 24 × 14⁄24 = **38 AF** at
  the midnight in between. Where two consecutive days both have readings this
  matches the Adjusted Reading on the CVC turnout sheets exactly (the sheets show
  it on the following day's row).
- **Turned on or off between readings:** if the earlier reading had 0 flow, the
  turnout was off, so the meter stays flat until just before the later reading —
  as long before as the later reading's flow takes to pass the water gained —
  instead of spreading it back over the days it was off. The reverse applies when
  the later reading has 0 flow.
- **No reading that day:** the previous reading repeats in the Observed column
  (greyed). Gaps are expected only while a turnout is off, when the meter doesn't
  move and the day is 0 AF. If the meter did move across a day with no reading,
  the day is marked ≈ ("estimated").
- **After the last reading:** held flat if the last flow entered was 0; otherwise
  the midnight shows — until the next reading comes in (and the month's total
  notes how many days are waiting).
- **Totals** sum CFS / Day and AF / Day for the month's own days only, **without
  the starting row or the next month's 1st**.
- **0000 on the 1st – 2400 on the last day:** the line under Total shows the
  meter at midnight starting the month (the starting row's midnight) and at
  midnight ending the last day (each worked out from the readings either side),
  and the AF between them. It normally equals the AF total; it differs only by
  rounding, or when a day in the month is still waiting on a reading.
- **Correcting:** supervisors, admins and water planners tap an Observed Reading
  to correct a mis-keyed meter reading. The correction is stored in
  `readings_canal.adjusted_af`, the operator's entry is kept (and shown in the
  Note on export), the midnights either side are recalculated, and "Use
  Original" removes it. A reason is required and the change is logged like a
  History edit (below). `PUT /api/canal-readings/:id/adjusted` enforces the role.
- **Export:** CSV (one section per turnout), Excel (one sheet per turnout) and
  PDF (one page per turnout).

The calculation is `buildCanalMonthly()` in `server.js`; the JSON endpoint and
the Excel export share it, so the screen and the spreadsheet cannot disagree.

---

## WaterMark — Pond Map Locations (`pond_points`)

The polygon map shown when tapping a card's map button is built from points stored in
`pond_points`. Each row is one corner of the polygon. After migration 016, the table
supports both regular ponds and river outlets.

### Table structure

```
pond_points
  point_id    SERIAL PRIMARY KEY
  pond_id     INT REFERENCES ponds(pond_id) ON DELETE CASCADE      -- set for pond polygons
  outlet_id   INT REFERENCES river_outlets(outlet_id) ON DELETE CASCADE  -- set for outlet polygons
  name        TEXT        -- denormalized entity name (for easy querying)
  point_order INT         -- 1, 2, 3, … corner order matters for polygon shape
  geom        GEOMETRY(Point, 4326)  -- lon/lat WGS-84
```

Exactly one of `pond_id` or `outlet_id` must be set per row (enforced by CHECK constraint).

### Adding polygon points

```sql
-- Pond polygon (use pond_id)
INSERT INTO pond_points (pond_id, name, point_order, geom) VALUES
  (3, 'East Pond', 1, ST_SetSRID(ST_MakePoint(-119.4521, 35.3712), 4326)),
  (3, 'East Pond', 2, ST_SetSRID(ST_MakePoint(-119.4498, 35.3712), 4326)),
  (3, 'East Pond', 3, ST_SetSRID(ST_MakePoint(-119.4498, 35.3695), 4326)),
  (3, 'East Pond', 4, ST_SetSRID(ST_MakePoint(-119.4521, 35.3695), 4326));

-- River outlet polygon (use outlet_id)
INSERT INTO pond_points (outlet_id, name, point_order, geom) VALUES
  (2, 'Basin 9', 1, ST_SetSRID(ST_MakePoint(-119.4610, 35.3750), 4326)),
  (2, 'Basin 9', 2, ST_SetSRID(ST_MakePoint(-119.4585, 35.3750), 4326)),
  (2, 'Basin 9', 3, ST_SetSRID(ST_MakePoint(-119.4585, 35.3730), 4326)),
  (2, 'Basin 9', 4, ST_SetSRID(ST_MakePoint(-119.4610, 35.3730), 4326));
```

Use the **Pond GPS Picker** (Settings → tap version 5× → Pond GPS Picker) to capture
coordinates on a satellite map and generate the INSERT statements automatically.
Select `pond_id` or `outlet_id` from the Type dropdown before clicking points.

At least 3 points are required before a polygon is drawn. The map also shows:
- **Blue label** — staff gauge location (`ponds.gauge_lat/gauge_lon` or `river_outlets.gauge_lat/gauge_lon`)
- **Orange labels** — gate locations (`pond_connections.gate_lat/gate_lon`)

Use the GPS Picker's **UPDATE existing row** mode to set those lat/lon columns.
