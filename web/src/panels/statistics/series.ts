/**
 * Which chart colour and number a model has. It keeps both for the whole
 * session, at every drill-down level and whatever the filter. Colours follow
 * the chart palette's fixed order and come round again after the eighth; the
 * number never does, and is what tells two parts apart without seeing colour.
 */
const COLORS = 8;

export type Series = { color: (model: string) => string, number: (model: string) => number };

export function createSeries(): Series {
  const order = new Map<string, number>();
  const number = (model: string) => {
    if (!order.has(model)) order.set(model, order.size + 1);
    return order.get(model) as number;
  };
  return { number, color: (model) => `var(--chart-${(number(model) - 1) % COLORS + 1})` };
}
