import { getTranslations } from "next-intl/server";
import { saveBilledWeightsAction } from "@/app/actions/billed-weights";
import { BILLED_WEIGHT_FORM_ROWS, billedWeightEntries } from "@/lib/products/extras";

function kgValue(grams: number) {
  return String(grams / 1000).replace(".", ",");
}

/**
 * « Poids facturé par le transporteur » (sourcer / admin): for the quantities that ship in
 * a carton billed « au volume », the weight the carrier really bills. The COGS of these
 * quantities is computed at that weight everywhere; the client sees it and is notified.
 */
export async function BilledWeightsForm({
  productId,
  quoteJson,
}: {
  productId: string;
  quoteJson: Record<string, unknown> | null;
}) {
  const t = await getTranslations("sourcer.billedWeight");
  const entries = billedWeightEntries(quoteJson);
  const rows = [
    ...entries,
    ...Array.from({ length: Math.max(0, BILLED_WEIGHT_FORM_ROWS - entries.length) }, () => null),
  ].slice(0, BILLED_WEIGHT_FORM_ROWS);
  const input = "rounded-lg border border-[var(--line)] bg-[var(--bg)] px-2 py-1.5 text-sm text-[var(--ink)]";
  return (
    <section className="rounded-2xl border border-[var(--line)] bg-[var(--card)] p-6">
      <h2 className="text-sm font-semibold">{t("title")}</h2>
      <p className="mt-1 max-w-3xl text-xs text-[var(--muted)]">{t("lead")}</p>
      <ul className="mt-2 max-w-3xl list-disc pl-5 text-xs text-[var(--muted)]">
        <li>{t("how1")}</li>
        <li>{t("how2")}</li>
        <li>{t("how3")}</li>
      </ul>
      {entries.length > 0 ? (
        <p className="mt-3 text-xs font-semibold text-[var(--ink)]">
          {t("active", { list: entries.map((entry) => `×${entry.quantity} = ${kgValue(entry.weightG)} kg`).join(" · ") })}
        </p>
      ) : (
        <p className="mt-3 text-xs text-[var(--muted)]">{t("none")}</p>
      )}
      <form action={saveBilledWeightsAction} className="mt-4 flex flex-col gap-2">
        <input type="hidden" name="product_id" value={productId} />
        <div className="grid grid-cols-[5rem_7rem_1fr_7rem] gap-2 text-xs text-[var(--muted)]">
          <span>{t("qty")}</span>
          <span>{t("kg")}</span>
          <span>{t("note")}</span>
          <span>{t("since")}</span>
        </div>
        {rows.map((entry, index) => (
          <div key={index} className="grid grid-cols-[5rem_7rem_1fr_7rem] items-center gap-2">
            <input
              name={`row${index}_qty`}
              inputMode="numeric"
              defaultValue={entry ? String(entry.quantity) : ""}
              placeholder="5"
              aria-label={t("qty")}
              className={input}
            />
            <input
              name={`row${index}_kg`}
              inputMode="decimal"
              defaultValue={entry ? kgValue(entry.weightG) : ""}
              placeholder="2,1"
              aria-label={t("kg")}
              className={input}
            />
            <input
              name={`row${index}_note`}
              defaultValue={entry?.note ?? ""}
              placeholder={t("notePlaceholder")}
              maxLength={200}
              aria-label={t("note")}
              className={input}
            />
            <span className="text-xs text-[var(--muted)]">{entry?.at ?? "—"}</span>
          </div>
        ))}
        <p className="text-xs text-[var(--muted)]">{t("removeHint")}</p>
        <div>
          <button className="rounded-lg bg-[var(--ink)] px-4 py-2 text-sm font-semibold text-[var(--bg)]">
            {t("save")}
          </button>
        </div>
      </form>
    </section>
  );
}
