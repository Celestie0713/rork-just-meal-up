/** How a typed food or eatery name is matched against the saved list. */

const SYNONYMS: Record<string, string[]> = {
  burger: ["burger"],
  congee: ["congee", "porridge", "bubur", "粥"],
  porridge: ["congee", "porridge", "bubur", "粥"],
  coffee: ["coffee", "kopi", "cafe", "café"],
  cafe: ["cafe", "café", "coffee shop"],
  noodle: ["noodle", "mee ", "mi ", "面", "麵"],
  noodles: ["noodle", "mee ", "mi ", "面", "麵"],
  rice: ["rice", "nasi", "饭", "飯"],
  chicken: ["chicken", "ayam", "鸡", "雞"],
  seafood: ["seafood", "ikan bakar", "海鲜", "海鮮"],
  fish: ["fish", "ikan", "鱼", "魚"],
  japanese: ["japanese", "sushi", "ramen"],
  korean: ["korean"],
  chinese: ["chinese"],
  indian: ["indian", "banana leaf"],
  malaysian: ["malaysian", "malay ", "nasi lemak", "mamak"],
  indonesian: ["indonesian"],
  thai: ["thai"],
  vietnamese: ["vietnamese", "pho "],
  italian: ["italian", "italiano", "trattoria", "ristorante", "osteria", "pasta", "spaghetti", "risotto"],
  french: ["french"],
  mexican: ["mexican", "taco"],
  filipino: ["filipino"],
  spanish: ["spanish", "tapas"],
  turkish: ["turkish", "kebab"],
  "dim sum": ["dim sum", "dimsum", "点心", "點心"],
  "chicken rice": ["chicken rice", "nasi ayam", "鸡饭", "雞飯"],
  "bak kut teh": ["bak kut teh", "肉骨茶"],
  "roti canai": ["roti canai", "mamak"],
  "nasi lemak": ["nasi lemak"],
  dessert: ["dessert", "ice cream", "甜品"],
  breakfast: ["breakfast", "brunch", "kopitiam"],
  steak: ["steak"],
  pizza: ["pizza"],
  sushi: ["sushi"],
  ramen: ["ramen"],
  bar: ["bar ", "pub "],
};

/** Words that don't narrow anything down. */
const FILLER = new Set(["restaurant", "restaurants", "food", "place", "places", "stall", "shop", "best", "good", "the", "a"]);

/** True when the eatery's own name shows the food (stronger than its listed category, which is often wrong). */
export function nameMatcher(query: string): (name: string) => boolean {
  const match = foodMatcher(query);
  return (name) => match(name, "");
}

export function foodMatcher(query: string): (name: string, category: string) => boolean {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w && !FILLER.has(w));
  if (words.length === 0) return () => true;
  const phrase = words.join(" ");
  const singular = phrase.replace(/s$/, "");
  const options = SYNONYMS[phrase] ?? SYNONYMS[singular] ?? [singular];
  return (name, category) => {
    // Padded so whole-word options like "mee " can't match inside a word.
    const text = ` ${name.toLowerCase()} | ${category.replace(/_/g, " ")} `;
    const has = (o: string) => text.includes(/^[a-z]/.test(o) ? ` ${o}` : o);
    return options.some(has) || (words.length > 1 && words.every(has));
  };
}

const plain = (s: string) => s.toLowerCase().normalize("NFD").replace(/[^\p{L}\p{N}]/gu, "");

export function matchesBrand(name: string, brand: string): boolean {
  const wanted = plain(brand);
  return wanted.length >= 2 && plain(name).includes(wanted);
}
