import { connection } from "next/server";
import { Badge, Empty, Stat } from "@/components/ui";
import { charges } from "@/lib/data";
import type { Charge } from "@/lib/data";
import { dateTime, duration, fmt, money, num } from "@/lib/format";

/**
 * Energy put in. The car's own session counter, unless Tesla billed clearly more (the stream can
 * miss most of a session, e.g. when the car was asleep at the start), then Tesla's billed kWh.
 */
function added(c: Charge): { kwh: number | null; billed: boolean } {
  const car = num(c.energy_added_kwh);
  const billed = num(c.billed_kwh);
  if (billed !== null && (car === null || car < billed * 0.8)) return { kwh: billed, billed: true };
  return { kwh: car, billed: false };
}

/** Average charging speed: energy added over the session's length. */
function avgKw(c: Charge): number | null {
  const kwh = added(c).kwh;
  const min = num(c.duration_min);
  return kwh !== null && min ? kwh / (min / 60) : null;
}

/** What the session really cost per kWh after credits, next to Tesla's posted rate. */
function perKwh(c: Charge): { paid: number | null; rate: number | null } {
  const kwh = num(c.billed_kwh);
  const cost = num(c.cost);
  return { paid: cost !== null && kwh ? cost / kwh : null, rate: num(c.price_per_kwh) };
}

const PRICING: Record<string, string> = {
  CREDIT: "free (credits)",
  CREDIT_PARTIAL_PAYMENT: "part credits",
  NO_CHARGE: "free",
};

export default async function ChargesPage() {
  await connection();
  const rows = await charges(1000);
  if (!rows.length) return <Empty>No charging sessions yet.</Empty>;

  const total = rows.reduce((s, c) => s + (added(c).kwh ?? 0), 0);
  const dcShare = rows.filter((c) => c.charger === "DC").reduce((s, c) => s + (added(c).kwh ?? 0), 0);
  const billed = rows.filter((c) => c.cost !== null);
  const currency = billed[0]?.currency ?? null;
  const paid = billed.reduce((s, c) => s + (num(c.cost) ?? 0), 0);
  const value = billed.reduce((s, c) => s + (num(c.list_cost) ?? 0), 0);
  const paidKwh = billed.reduce((s, c) => s + (num(c.cost) ? (num(c.billed_kwh) ?? 0) : 0), 0);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Sessions" value={rows.length} />
        <Stat label="Energy added" value={fmt(total, 0, "kWh")} />
        <Stat label="Fast charging share" value={fmt(total ? (dcShare / total) * 100 : null, 0, "%")} />
        {billed.length ? (
          <Stat
            label="Paid at Superchargers"
            value={money(paid, currency)}
            hint={
              value > paid
                ? `${money(value - paid, currency)} covered by credits · ${billed.length} sessions`
                : paidKwh
                  ? `${money(paid / paidKwh, currency, 3)}/kWh on average`
                  : `${billed.length} sessions`
            }
          />
        ) : null}
      </div>
      <div className="overflow-x-auto rounded-xl border border-zinc-800">
        <table className="w-full text-sm">
          <thead className="bg-zinc-900 text-left text-xs uppercase tracking-wide text-zinc-500">
            <tr>
              <th className="px-4 py-3">Start</th>
              <th className="px-4 py-3">Type</th>
              <th className="px-4 py-3 text-right">Duration</th>
              <th className="px-4 py-3 text-right">Battery</th>
              <th className="px-4 py-3 text-right">Added</th>
              <th className="px-4 py-3 text-right">Avg power</th>
              <th className="px-4 py-3 text-right">Max power</th>
              <th className="px-4 py-3 text-right">Cost</th>
              <th className="px-4 py-3 text-right">Per kWh</th>
              <th className="px-4 py-3">Location</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800/70">
            {rows.map((c) => (
              <tr key={c.charge_id} className="hover:bg-zinc-900/70">
                <td className="px-4 py-2.5">
                  {dateTime(c.start_ms)} {c.in_progress ? <Badge tone="green">charging</Badge> : null}
                </td>
                <td className="px-4 py-2.5">
                  <Badge tone={c.charger === "DC" ? "amber" : "sky"}>{c.charger}</Badge>{" "}
                  <span className="text-xs text-zinc-500">{c.fast_charger_type ?? ""}</span>
                </td>
                <td className="px-4 py-2.5 text-right text-zinc-400">{duration(c.duration_min)}</td>
                <td className="px-4 py-2.5 text-right text-zinc-400">
                  {fmt(c.start_soc, 0)}→{fmt(c.end_soc, 0, "%")}
                </td>
                <td className="px-4 py-2.5 text-right" title={added(c).billed ? "Energy billed by Tesla" : undefined}>
                  {fmt(added(c).kwh, 1, "kWh")}
                  {added(c).billed ? <span className="ml-1 text-[10px] text-zinc-500">billed</span> : null}
                </td>
                <td className="px-4 py-2.5 text-right" title="Energy added ÷ session duration">
                  {fmt(avgKw(c), avgKw(c) !== null && avgKw(c)! < 20 ? 1 : 0, "kW")}
                </td>
                <td className="px-4 py-2.5 text-right text-zinc-400">{fmt(c.max_power_kw, 0, "kW")}</td>
                <td
                  className="px-4 py-2.5 text-right tabular-nums"
                  title={
                    c.cost !== null
                      ? `${fmt(c.billed_kwh, 2, "kWh")} at ${money(c.price_per_kwh, c.currency, 2)}/kWh = ${money(c.list_cost, c.currency)}`
                      : "Tesla only reports prices of Supercharger sessions"
                  }
                >
                  {c.cost !== null ? (
                    <>
                      {money(c.cost, c.currency)}
                      {c.pricing && PRICING[c.pricing] ? (
                        <div className="text-[11px] text-emerald-400/80">
                          {PRICING[c.pricing]}
                          {num(c.list_cost) && num(c.list_cost)! > num(c.cost)! ? ` · was ${money(c.list_cost, c.currency)}` : ""}
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <span className="text-zinc-600">—</span>
                  )}
                </td>
                <td
                  className="px-4 py-2.5 text-right tabular-nums"
                  title={c.cost !== null ? "Paid per kWh after credits · Tesla's posted rate below" : undefined}
                >
                  {perKwh(c).paid !== null ? (
                    <>
                      {money(perKwh(c).paid, c.currency, 3)}
                      {perKwh(c).rate !== null && Math.abs(perKwh(c).rate! - perKwh(c).paid!) > 0.0005 ? (
                        <div className="text-[11px] text-zinc-500">rate {money(perKwh(c).rate, c.currency, 2)}</div>
                      ) : null}
                    </>
                  ) : perKwh(c).rate !== null ? (
                    <span className="text-zinc-400">{money(perKwh(c).rate, c.currency, 2)}</span>
                  ) : (
                    <span className="text-zinc-600">—</span>
                  )}
                </td>
                <td className="px-4 py-2.5 text-zinc-500">
                  {c.site ? <div className="text-zinc-300">{c.site}</div> : null}
                  {c.lat !== null && c.lon !== null ? (
                    <a
                      className="hover:text-zinc-300"
                      href={`https://www.openstreetmap.org/?mlat=${c.lat}&mlon=${c.lon}#map=16/${c.lat}/${c.lon}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {fmt(c.lat, 4)}, {fmt(c.lon, 4)}
                    </a>
                  ) : c.site ? null : (
                    "—"
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
