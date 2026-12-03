import { allow, available, fields, id, integer, lookup, object, product, requireThat, sum } from "../rules.js";
import type { Context, Data } from "../rules.js";
import type { CargoClass, WindowLoad } from "../booking/calendar.js";

export interface Rate {
  base: number;
  perUnit: number;
  per100Kg: number;
}

export interface PriceBook {
  id: string;
  currency: "CNY";
  start: number;
  end: number;
  publishedBy: string;
  rates: Record<CargoClass, Rate>;
  denialFee: number;
  noShowFee: number;
}

export interface Quote {
  book: string;
  currency: "CNY";
  rate: Rate;
  noShowFee: number;
  denialFee: number;
  projected: number;
}

export type PriceBooks = Record<string, PriceBook>;

function rate(raw: unknown): Rate {
  const data = object(raw, "rate");
  fields(data, ["base", "perUnit", "per100Kg"]);
  return {
    base: integer(data.base, "base", 0, 100_000_000),
    perUnit: integer(data.perUnit, "perUnit", 0, 100_000_000),
    per100Kg: integer(data.per100Kg, "per100Kg", 0, 100_000_000),
  };
}

export function publishPrice(books: PriceBooks, input: Data, ctx: Context): PriceBook {
  allow(ctx.actor, "finance");
  fields(input, ["id", "start", "end", "rates", "denialFee", "noShowFee"]);
  const key = id(input.id);
  available(books, key, "price book");
  const start = integer(input.start, "effective start", ctx.now);
  const end = integer(input.end, "effective end", start + 1);
  const rates = object(input.rates, "rates");
  fields(rates, ["dry", "chilled"]);
  const book: PriceBook = {
    id: key,
    currency: "CNY",
    start,
    end,
    publishedBy: ctx.actor.name,
    rates: { dry: rate(rates.dry), chilled: rate(rates.chilled) },
    denialFee: integer(input.denialFee, "denial fee", 0, 100_000_000),
    noShowFee: integer(input.noShowFee, "no-show fee", 0, 100_000_000),
  };
  books[key] = book;
  return book;
}

export function effective(books: PriceBooks, key: string, time: number): PriceBook {
  const book = lookup(books, key, "price book");
  requireThat(time >= book.start && time < book.end, "price-inactive", key);
  return book;
}

export function charges(quantities: WindowLoad, value: Rate) {
  return {
    basic: value.base,
    handling: product(quantities.units, value.perUnit),
    mass: product(Math.ceil(quantities.kg / 100), value.per100Kg),
  };
}

export function quote(book: PriceBook, kind: CargoClass, quantities: WindowLoad): Quote {
  const current = book.rates[kind];
  return {
    book: book.id,
    currency: book.currency,
    rate: { ...current },
    denialFee: book.denialFee,
    noShowFee: book.noShowFee,
    projected: sum(Object.values(charges(quantities, current))),
  };
}
