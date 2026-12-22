"""Fill the app's saved eatery list from Overture Maps open data.

Needs duckdb (pip install duckdb). Run from the project root:
  rork env run -- python3 functions/scripts/import-eateries.py 2026-12-16.0
Add countries by extending AREAS. Re-running replaces each grid square.
"""
import json, math, os, sys, urllib.request
import duckdb

RELEASE = sys.argv[1]
URL = "https://just-meal-up-backend.rork.app/eateries/import"
# country code -> [west, south, east, north] boxes
AREAS = {"MY": [[99.5, 0.8, 119.5, 7.5]], "SG": [[103.5, 1.1, 104.2, 1.5]]}
PATH = f"s3://overturemaps-us-west-2/release/{RELEASE}/theme=places/type=place/*"

db = duckdb.connect()
for q in ["INSTALL httpfs", "LOAD httpfs", "INSTALL spatial", "LOAD spatial", "SET s3_region='us-west-2'"]:
    db.execute(q)
boxes = " or ".join(
    f"(bbox.xmin between {w} and {e} and bbox.ymin between {s} and {n})" for bs in AREAS.values() for w, s, e, n in bs
)
codes = ",".join(f"'{c}'" for c in AREAS)
rows = db.execute(f"""
  select id, names."primary", (bbox.ymin+bbox.ymax)/2, (bbox.xmin+bbox.xmax)/2,
         coalesce(addresses[1].locality, ''), coalesce(taxonomy."primary", ''),
         coalesce(addresses[1].freeform, ''), addresses[1].country
  from read_parquet('{PATH}')
  where ({boxes}) and addresses[1].country in ({codes}) and taxonomy.hierarchy[1] = 'food_and_drink'
    and confidence >= 0.6 and coalesce(operating_status, '') not like '%closed%' and names."primary" is not null
""").fetchall()

cells = {}
for i, name, lat, lng, area, category, address, country in rows:
    cells.setdefault((math.floor(lat * 20), math.floor(lng * 20)), []).append(
        [i.replace("-", "")[-16:], name[:90], round(lat, 5), round(lng, 5), area[:40], category, address[:90], country])

def send(batch):
    req = urllib.request.Request(URL, json.dumps({"rows": batch}).encode(), {
        "Content-Type": "application/json", "User-Agent": "eatery-import",
        "Authorization": f"Bearer {os.environ['IMPORT_KEY']}"})
    urllib.request.urlopen(req, timeout=60).read()

batch, size = [], 0
for (y, x), items in cells.items():
    data = json.dumps(items, ensure_ascii=False, separators=(",", ":"))
    n = len(data.encode())
    assert n < 1_900_000, f"square {y},{x} too big"
    if batch and size + n > 3_000_000:
        send(batch); batch, size = [], 0
    batch.append([y, x, data]); size += n
if batch:
    send(batch)
print(f"saved {len(rows)} eateries in {len(cells)} squares")
