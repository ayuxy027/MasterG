interface Series<Row> {
  key: keyof Row & string;
  name: string;
  color?: string;
}

interface BarChartProps<Row> {
  data: Row[];
  /** The field that names each group. */
  label: keyof Row & string;
  series: Series<Row>[];
  height: number;
  format?: (value: number) => string;
  /** Top of the scale. The highest value by default. */
  max?: number;
}

/** Grouped bars in plain HTML. A row's own `fill` is used when its series has no colour. */
export default function BarChart<Row extends object>({
  data,
  label,
  series,
  height,
  format = String,
  max = Math.max(...data.flatMap((row) => series.map(({ key }) => Number(row[key])))),
}: BarChartProps<Row>) {
  return (
    <figure>
      <div className="flex items-end gap-3 sm:gap-5 border-b border-slate-200" style={{ height }}>
        {data.map((row) => (
          <div key={String(row[label])} className="flex flex-1 items-end justify-center gap-1 h-full min-w-0">
            {series.map(({ key, name, color }) => {
              const value = Number(row[key]);
              return (
                <div
                  key={key}
                  className="flex flex-col justify-end flex-1 h-full max-w-24 text-center"
                  title={`${String(row[label])}, ${name}: ${format(value)}`}
                >
                  <span className="mb-1 text-xs text-slate-600">{format(value)}</span>
                  {/* 88%: leaves room for the value above the highest bar. */}
                  <div
                    className="rounded-t-md"
                    style={{
                      height: `${(value / max) * 88}%`,
                      background: color ?? (row as { fill?: string }).fill ?? "#f97316",
                    }}
                  />
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className="flex gap-3 sm:gap-5 mt-2">
        {data.map((row) => (
          <span
            key={String(row[label])}
            className="flex-1 min-w-0 text-[11px] leading-tight text-center text-slate-500 whitespace-pre-line break-words"
          >
            {String(row[label])}
          </span>
        ))}
      </div>
      {series.length > 1 && (
        <figcaption className="flex justify-center gap-5 mt-4 text-sm text-slate-600">
          {series.map(({ key, name, color }) => (
            <span key={key} className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-sm" style={{ background: color }} />
              {name}
            </span>
          ))}
        </figcaption>
      )}
    </figure>
  );
}
