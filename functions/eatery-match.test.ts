import { expect, test } from "bun:test";
import { foodMatcher, matchesBrand, nameMatcher } from "./eatery-match";

test("food words match names, categories and local words", () => {
  expect(foodMatcher("congee")("强记海鲜粥", "restaurant")).toBe(true);
  expect(foodMatcher("burgers")("Ali Corner", "burger_restaurant")).toBe(true);
  expect(foodMatcher("italian restaurant")("Casa", "italian_restaurant")).toBe(true);
  expect(foodMatcher("chicken rice")("Nasi Ayam Kak Ti", "restaurant")).toBe(true);
  expect(foodMatcher("thai")("Muthaiah Stall", "restaurant")).toBe(false);
});

test("name matches ignore the listed category", () => {
  expect(nameMatcher("italian")("J Pasta", "restaurant")).toBe(true);
  expect(nameMatcher("italian")("Nana Tomyam", "italian_restaurant")).toBe(false);
  expect(nameMatcher("congee")("Bubur Nasi Sri MK", "restaurant")).toBe(true);
});

test("an eatery name ignores spaces and punctuation", () => {
  expect(matchesBrand("Only-Buns PJ", "only buns")).toBe(true);
  expect(matchesBrand("Buns Only", "only buns")).toBe(false);
});
