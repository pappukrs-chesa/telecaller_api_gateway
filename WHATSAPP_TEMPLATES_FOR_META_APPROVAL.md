# WhatsApp Templates for Meta Approval — Go-Live Pack

**Project:** TeleCaller CRM (Chesa Dental) — `telecaller_api_gateway`
**WhatsApp Business Account (WABA) ID:** `533013446553813` · **Phone Number ID:** `500138309848954` (Graph API v21.0)
**Prepared:** 2026-07-13 · **Live Meta status checked:** 2026-07-13 (read-only Graph API query)

> **Bottom line:** The code references **9 templates**. **6 are already APPROVED and variable-matched**,
> **1 (quotation) is APPROVED**, and **3 are MISSING and must be created + approved before those features work.**
> The 3 missing ones are the only real blocker on the template side.

---

## 0. THE GAP — templates that still need to be created & approved (action needed)

Checked live against Meta today. These 3 are referenced in the running code but **do not exist in the WABA**,
so any feature that sends them will fail once we go live:

| Template (exact name code expects) | Blocks | Category | Lang | Vars | Header | Priority |
|---|---|---|---|---|---|---|
| **`chesa_drip_24month`** | The entire **24-month "already-purchased" drip** — every send in that track fails | MARKETING | `en` | `{{1}}` equipment, `{{2}}` (internal index — don't show) | none | **HIGH** — 24m track is built in code, only the template is missing |
| **`meeting_confirmation`** | **Every booked meeting** (Zoom + physical) confirmation message — a NEW requirement in BuildSpec Amendment 3 §1 | UTILITY | `en` | `{{1}}` name, `{{2}}` date & time, `{{3}}` Zoom link **or** venue | none | **HIGH** — Amendment 3 explicitly requires auto meeting confirmations |
| **`chesa_firstcontact_v1`** | First-contact WhatsApp (named in the Go-Live Runbook gate). **Note:** first contact is *call-only* in code today, so not an immediate blocker — confirm with dev whether first contact should send WhatsApp at all | MARKETING | `en` | TBD (confirm with dev) | none | **MEDIUM** — needed only if first-contact WhatsApp is turned on |

> The other 3 approved-and-matched drip templates (`chesa_drip_1month/3month/6month`) have **2 body variables**,
> so `chesa_drip_24month` must be authored the **same way** (2 variables) or the send fails on a parameter mismatch.
> ⚠️ **`{{2}}` is an internal touch-index number** — write the copy so it is not shown to the customer (or ask the
> dev to stop passing it). This applies to all four drip templates.

**For `meeting_confirmation` you can also split it** into two templates with different copy and point the env vars at them:
`WHATSAPP_MEETING_TEMPLATE_ZOOM` (link copy) and `WHATSAPP_MEETING_TEMPLATE_PHYSICAL` (venue copy). Decision for Adeesh.

---

## 1. Already APPROVED and matched (no action — verified today)

These are live in Meta, correct category, and their variable count matches exactly what the code sends:

| Template | Purpose | Status | Category | Lang | Vars | Header |
|---|---|---|---|---|---|---|
| `chesa_drip_1month` | 1-Month drip (hot / near-term) | ✅ APPROVED | MARKETING | en | 2 | none |
| `chesa_drip_3month` | 3-Month drip (education + nurture) | ✅ APPROVED | MARKETING | en | 2 | none |
| `chesa_drip_6month` | 6-Month+ drip (long nurture) | ✅ APPROVED | MARKETING | en | 2 | none |
| `chesa_drip_generic` | Drip fallback (safety net) | ✅ APPROVED | MARKETING | en | 2 | none |
| `chesa_recovery_v1` | Re-engage after 4 failed calls | ✅ APPROVED | MARKETING | en | 3 | none |
| `chesa_clarify` | Auto re-prompt on an unclear reply | ✅ APPROVED | MARKETING | en | 0 | none |
| `quotation_document_1` | Quotation PDF delivery | ✅ APPROVED | UTILITY | en | 3 | **DOCUMENT (PDF)** |

Variable contracts (what the code passes):
- **Drip** `{{1}}` = equipment interest (e.g. "dental chair"), `{{2}}` = internal index (don't surface).
- **Recovery** `{{1}}` = doctor name, `{{2}}` = telecaller name, `{{3}}` = equipment interest.
- **Quotation** `{{1}}` = customer name, `{{2}}` = quote number, `{{3}}` = amount (₹), + PDF as the document header.

---

## 2. How the messaging works (context for the manager)

- Every business-initiated WhatsApp is a **Meta-approved template** — Meta blocks free-text business-initiated messages.
- **Free text** is allowed only inside the **24-hour customer-care window** (within 24h of the customer messaging us). Reps can type free replies only in that window.
- Customers who reply **STOP** are opted out and never messaged again (built and always honoured).
- **Two families:** nurture/education (drip) = **MARKETING**; transactional (quotation/meeting/recovery/clarify) = **UTILITY/MARKETING**.

### How "educational / 7-day / 60-day" maps to the build
There are no separate "7-day"/"60-day" lists — the educational content lives inside **four drip tracks**, auto-chosen by how far off the purchase is:

| Your term | Actual track | Span | Character | Template |
|---|---|---|---|---|
| Near-term / "7-day" | **1-Month drip** | ~17 days | Call-led + WhatsApp | `chesa_drip_1month` ✅ |
| "60-day" education | **3-Month drip** | up to ~90 days | Balanced education + nurture | `chesa_drip_3month` ✅ |
| Long nurture | **6-Month+ drip** | ~168 days | Mostly WhatsApp | `chesa_drip_6month` ✅ |
| Already-purchased | **24-Month drip** | ~715 days | Retention → advocacy → re-buy | `chesa_drip_24month` ❌ **missing** |

The **recovery** flow separately uses "7 days then 60-day dormant": after 4 failed calls we send `chesa_recovery_v1`; no reply in **7 days** → a **60-day** dormant clock starts.

---

## 3. Messages sent based on customer replies (reply → action map)

| Customer reply (intent) | What the system does | Template sent? |
|---|---|---|
| **STOP / opt-out** | Marks opted-out; never messages again | none |
| **Wants a meeting** | Notifies rep to schedule; on booking → `meeting_confirmation` | later, on booking (**needs the missing template**) |
| **Changed details / wants Zoom** | Flags lead for re-qualification + notifies rep | none |
| **Vague / unclear** | Auto-sends `chesa_clarify` (bounded re-prompts, then hands to rep) | **`chesa_clarify`** ✅ |
| **Any reply within 24h** | Rep can free-text reply from the Replies tab | free text (no template) |
| **No reply to a drip** | Continues to next scheduled touch; a reply exits the drip to a human | next drip template |

The only **auto** response template is `chesa_clarify`. Meeting/quotation/recovery are triggered by rep/engine actions.

---

## 4. Drip tracks at a glance (content already defined in code)

| Track | WhatsApp touches | Calls | Total touches | Span | Per-track template |
|---|---|---|---|---|---|
| 1-Month | 5 | 4 | 9 | ~17 days | `chesa_drip_1month` ✅ |
| 3-Month | 15 | 4 | 19 | ~90 days | `chesa_drip_3month` ✅ |
| 6-Month+ | 11 | 2 | 13 | ~168 days | `chesa_drip_6month` ✅ |
| 24-Month | 12 | 4 | 16 | ~715 days | `chesa_drip_24month` ❌ **create this** |

Each track's touch-by-touch message purpose and day-from-entry is documented in
`Build_specs/Drip_Nurturing_Sequences_Template_Plan.pdf` (regenerate via `node scripts/generateDripTemplatesReport.js`).
Today the engine sends **one template per track**; **43 optional per-touch templates** (`chesa_drip_1m_t02`, …) are a
later Phase-9 nicety for tailored copy — **not needed for go-live** (the engine falls back to the per-track template).

---

## 5. Remaining before go-live — checklist (reconciled with the Go-Live Runbook + Amendment 3)

**Templates (the only template-side gap)**
- [ ] Create + approve **`chesa_drip_24month`** (MARKETING, en, **2 body vars**, matching the other drips).
- [ ] Create + approve **`meeting_confirmation`** (UTILITY, en, 3 body vars) — or split Zoom/physical and set the env vars.
- [ ] Decide whether first contact sends WhatsApp; if yes, create **`chesa_firstcontact_v1`**.
- [ ] Finalize the drip **`{{2}}` index** handling so it isn't shown to customers.
- [ ] (Later) author the 43 per-touch drip templates for tailored copy.

**Go-live flags (server `.env`, per Go-Live Runbook — all default OFF/dry-run)**
- [ ] `WHATSAPP_DRY_RUN` — **currently `false` (LIVE)** in the local `.env`. On the server, keep it `true` until every required template is approved, then flip per the canary procedure.
- [ ] `ROUTE_OUTCOMES` — wires call dispositions into drip/archive/re-qual routing.
- [ ] `FIRST_CONTACT_AUTOMATION` — first-contact seeding + call nudges (currently `true` locally).
- [ ] `WHATSAPP_INBOUND_ROUTING` — inbound classifier side-effects (currently `true` locally).
- [ ] Set `WHATSAPP_APP_SECRET` (webhook signature verification, fail-closed) and **rotate `WHATSAPP_ACCESS_TOKEN`** before prod.

**Compliance**
- [ ] Confirm **opt-in/consent** source for the lead list (Meta requires demonstrable opt-in for MARKETING).
- [ ] Confirm the phone number's **quality rating & messaging tier** (daily unique-recipient cap).

**Technical readiness (dev)**
- [ ] `SERVER_PUBLIC_URL` publicly reachable so Meta can fetch the quotation PDF (document header).
- [ ] `instances: 1` + `exec_mode: fork` (single sender) and the `whatsapp_messages` UNIQUE send-dedup guard in place.
- [ ] Migrations applied, `npm test` green, Redis up, backfill/reconciliation clean (see Go-Live Runbook §2).
- [ ] Canary-test each newly approved template against the demo number (`WHATSAPP_DEMO_NUMBERS=919108337755`).

**From BuildSpec Amendment 3 (messaging-related items still to build)**
- [ ] Auto meeting-confirmation message on booking (needs `meeting_confirmation`) — §1.
- [ ] Zoom link **resend / reschedule** action, logged to the lead activity — §2.
- [ ] WhatsApp replies surfaced as **pipeline notifications** — §7.
- [ ] Design-fee (₹5k) **payment link** shareable during the meeting → confirm SAP document chain — §8. *(Note: an approved `cx_payment_link` template already exists in the WABA — confirm if it can be reused.)*

---

### Appendix — where each template lives in code
- Drip content/plan: `src/apis/telecaller/controllers/dripContent.js`, `src/queues/processors/dripEngine.processor.js`
- Recovery: `src/apis/telecaller/controllers/recovery.js` · Quotation: `src/apis/telecaller/controllers/quotationDelivery.js`
- Meeting: `src/utils/meetingWhatsapp.js` · Clarify/inbound: `src/apis/telecaller/controllers/webhooks.js`
- Send wrapper + 24h-window rules: `src/utils/whatsappClient.js`
- Go-live procedure: `claude-plan/GO_LIVE_RUNBOOK.md` · Review feedback: `Build_specs/BuildSpec_Amendment_3 (1).docx`

*Template approval status verified live via the Graph API on 2026-07-13. Re-verify before flipping `WHATSAPP_DRY_RUN=false`:*
`curl -s "https://graph.facebook.com/v21.0/533013446553813/message_templates?fields=name,status&access_token=<TOKEN>"`
