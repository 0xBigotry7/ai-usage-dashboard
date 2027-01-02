# BurnRings design guide

**Surface**  A native Mac utility and a compact web dashboard for watching subscriptions. Use quiet materials, legible type and the provider’s color for identity.
**First glance**  The viewer should find the limiting allowance, the amount left and the next personal reset in three seconds. A plan in order stays quiet: no dot, no badge, no green. What is said out loud is what needs a thought.
**Interaction**  Select a ring or its row to focus its countdown. Compare the pace bead to the remaining arc. Keep the original deadline visible when an announcement is present.

## What the marks mean

| Element | Meaning and behavior |
| --- | --- |
| Arc and large number | Remaining allowance. Convert used to remaining once. Zero is a real exhausted allowance. Use an em dash for a missing reading and keep its explanation nearby. |
| Nested rings | Limits drawing on the same pool. The longest window starts on the outside. Separate pools get a smaller dial. On the web, the leading allowance and the window rows can use different layouts. |
| Small contrasting bead | Share of time remaining in the current personal cycle. Compare the same rounded percentages as the visible numbers. Use an actual start and end when available. Flag a fallback month as approximate. Omit the bead for invalid or date-only intervals and respect the preference. |
| Gold diamond | A qualifying, pending Codex weekly announcement earlier than the personal reset. The current code checks a score of at least 80 and at most 48 hours ahead, among other conditions. Use `ResetPeriod.swift` for eligibility and `ResetMatch.swift` for recovery. Keep the personal timer independent. Historical odds alone never earn a diamond. |
| Ring color | A ring keeps its provider’s one color in every state, also when it is low or used up. Color says whose allowance it is, length says how much is left. Never color a ring by its level and never give a plan’s own limits two colors. An allowance for another provider’s models is that provider’s: Antigravity’s Claude share has its own small dial on the card, in Claude’s color. An old reading dims its ring. This holds for the Mac window, popover, notch and desktop widget. It holds for the web dashboard too, where the card’s edge and its status label, not the number, carry the warning. |
| Alert color | At the alert line the number turns danger red and a filled triangle stands beside it (`LowMark`). Both stay when the reading grows old: until the reset there can only be less. An old number that was in order turns grey, and one from before the reset is never called low. Amber is for announcements, a limit spent too fast, an old reading or a recoverable warning. Pair color with numbers, wording or a shape. |
| Pace line | One line under the reset bar says what the arc and bead show: keeping pace, runs out ≈ 2 days early, at the alert line, or used up with the time it is back. It speaks for the plan’s tightest limit and names it when that is not the first row. An old reading says its age there instead. Figures a tool saved for itself say there what brings new ones, and their age in the last line. One sentence about the tightest plan of all may stand beside the app’s name in the notch, only while there is something to say. A limit on one model or allowance is named as such: a plan whose Fable share is gone is not used up. |
| Unlabeled controls | The reset bar and the arrow have no word before them. Their meaning is in the tooltip and the accessibility label. The small dots at the foot of a card switch the arrangement of its rings and stay wherever a card has more than one. |
| Time and account | Preserve the reading’s own update time during retries. Distinguish accounts even when their plan and logo match. A fresh weekly reading cannot refresh an older five-hour window. |
| Tokens and money | Keep observed log counts, official API records, quota estimates and balances separate. Indicate the period, timezone, currency and pricing coverage for a value estimate. |

Canonical implementation locations are `collector/gauge.mjs`, `collector/billing-cycle.mjs`, `lib/quota-pace.ts` and the Mac files `GaugeModel.swift`, `GaugeViews.swift`, `QuotaPace.swift`, `LimitPace.swift` and `GaugeInspection.swift`. Mac sources live under `apps/macos-menu-bar/Sources/UsageMenuBar/`. Reuse the provider and window IDs in those models. Account names are for display only.

## Layout and visual tokens

- Mac window, menu popover and notch share the card’s meaning. Use the existing card and gauge components. At narrow widths collapse navigation before losing the percentage, reset or account suffix. Test 680 and 1160 pt. Include a populated and an exhausted plan.
- The Mac sidebar opens with the app’s mark and name. Names and icons are grey, the open page is the one line in full strength and lies on a plate, and only a provider’s mark takes a color, under the pointer or when open. A plan with a low limit has the triangle, an old reading the clock, the triangle where both are true, and the number is red only when it is its own limit that is low. Below 200 pt the sign sits on the icon, so the name keeps its room. Accounts of one source stand in a group, as do the cards of one computer; a closed group has the triangle when an account in it does. Never drop a page or the round update button to make it calmer.
- Desktop widgets show one plan (small) or a list of three or six (medium, large), those that need a look first, whatever the age of their reading. A single plan is shown by itself in every size, and two in a large widget one above the other: no list that is mostly empty. An old reading has the clock and its own age; only while the collector is away does the age of its last answer stand over the list for all of them. A list row has the ring around the provider’s mark. The system can take all color away, so every state also has a sign or a sentence. Keep the kind identifier `AIUsageQuotaPools`: changing it removes widgets people have placed. Shorten a line by leaving out a whole part, never half a number.
- Web overview uses `app/globals.css`. Existing dark colors include background `#0b0d10`, panel `#15181d`, foreground `#f4f1e8`, secondary `#8f96a0`, good `#7bf1a8`, warning `#f4ca71` and danger `#f58f83`. Use the existing variables. BurnBoard report and Atlas have their own light/dark variables in `collector/league/style.css` and `collector/league/atlas/atlas.css`.
- Use system fonts and tabular figures. Allow growth for Arabic and German-length labels. Align columns by unit. Test Arabic direction, Chinese line breaking and English truncation. Keep icon-only controls named for accessibility.
- Keyboard focus must survive refresh and remain visible. Escape should restore focus to the opener. Respect Reduce Motion and stop timed changes while the user is inspecting a card. Animate a state change once. Avoid idle motion behind numerical comparisons.
- `/display` must fit 480×320 and 800×480 without scrolling. Use paging when there are more plans. Never encode an unavailable plan as 0%.
- Mac Settings are **General**, **Display**, **Sync & Privacy**, **Sources**. Use those strings in instructions. The old deep links for Appearance and Other Places resolve to Display.

## States to design before adding a feature

| State | Show | Avoid |
| --- | --- | --- |
| No evidence of a subscription | A connection choice and a local sample | An unrequested wall of failed accounts |
| Only local logs | Observed tokens and the last observed day | An inferred quota percentage |
| Valid cache | Remaining amount, scope, timestamp and next known reset | Prompting for a key just to replace a usable reading |
| Stale or incomplete | Last valid value with age, missing windows and an action | Advancing the sample time on a failed refresh |
| Rate limited or offline | The saved reading and retry status | Bypassing provider backoff with animation or repeated refresh |
| Multiple accounts | A stable alias or ordinal on the row and detail | Combining two distinct reset clocks |
| Optional network operation | Destination, data categories, consent and how to stop | Coupling the visibility of a tab to permission to publish |

## Interaction checks

1. Put a usable quota or a setup action above aggregate costs. At 390×844 ensure at least one meaningful plan or primary setup action is visible. Collapse empty value metrics.
2. Give all sources one home. Use a primary setup category plus capability badges. Offer **Local reading**, **Tokens only**, **Needs permission** and **Needs setup** with the precise next action. List a tool that supports both keys and CLI once.
3. While completing GitHub or Google sign-in, keep one primary action. Explain the short-lived code, retain a way to switch methods and offer a neutral device name. Require a separate public alias preview before posting.
4. Keep the time and reset marks on personal quota views. For a share card, default to a UTC period, total, model mix and activity. Add API equivalent and net cache savings as optional details from a shared pricing result. Show coverage or omit money when it is unavailable. An API equivalent and a multiplier together reveal the fee. Keep that pair, device names, real names, account labels, raw paths, prompts, balances and future personal deadlines private by default.
5. Review portrait 1080×1440, square 1080×1080 and wide 1600×900. Preview must contain everything that gets exported. Preserve the sample watermark and incomplete-data notice. Keep the report, Atlas and native bridges on one card payload.

## Before a visual change ships

Use synthetic fixtures only. Check empty, trouble, full and multiple-account states. Capture light, dark and narrow Mac views, both web viewports and both kiosk sizes. `node scripts/render-widget.mjs <folder>` draws the desktop widget in every size, state and look. Check the quota threshold, pace preference, timer, focus, keyboard and reduced motion. Click every BurnBoard tab, open the scan sheet and download each PNG. Inspect the console and the rendered image. Include the exact fixture, reproduction command and screenshot in the PR. The regression checks described here are acceptance targets, not a claim that CI already enforces them.

## BurnBoard medals

Each of the 37 achievements and eight usage levels has its own family of
parametric curves in 3D. Use spacing, overlap and fainter distant lines
to show depth. Leave open space between strands. Use light strokes on dark
surfaces and dark strokes on light surfaces. Avoid filled shapes, metallic
highlights and sweeping reflections. Locked badges also show a lock and progress.

Look up each ID in `collector/league/medals.json` even when filtering.
The Mac report and all three PNG formats share the same starting view from
`medals.webp`, a transparent 8 × 6 sheet of 384 × 384 px tiles.

Opening a badge loads the Canvas 2D renderer on demand. Project the same
curves as the static tile, then redraw only on input. Drag or use the arrow
keys to rotate. Home restores the starting view. Keep every angle inside
the frame and leave the static tile visible if the renderer fails to load.

To change artwork, edit `collector/league/atlas/medal-geometry.mjs`. For a
new ID, append the slot to the manifest and keep the Mac and web catalogs
in sync. Regenerate with `node scripts/render-medals.mjs` using Sharp and
Playwright Chromium in the authoring environment. Alternatively point
`PLAYWRIGHT_MODULE` at a Playwright module and `CHROME_PATH` at Chrome.
Review the contact sheet at small size, a locked item, and a rotated detail.
The checked-in sheet is used directly by every build.
