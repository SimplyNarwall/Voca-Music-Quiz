#!/usr/bin/env python3
"""Build the song bank from VocaDB and upload it to the game's worker.

    python3 scripts/bank.py --ranked 1500                  # the top 1500 originals by rating (easy/medium/hard)
    python3 scripts/bank.py --random 500                   # add 500 random songs to the random pool
    python3 scripts/bank.py --random 500 --min-score 20    # ...only ones with some VocaDB ratings
    add --upload to send them to the worker (needs VOCA_WORKER and VOCA_ADMIN_TOKEN), or --out bank.json to look first

Run --random again whenever you want a bigger random pool: uploads add to the bank, they never remove.
Only the Python standard library is used. VocaDB asks for a custom user agent and gentle request rates,
so this waits a second between requests. Song data is from VocaDB (CC BY 4.0).
"""
import argparse, json, os, random, sys, time, urllib.parse, urllib.request

API = "https://vocadb.net/api/songs"
UA = "voca-music-quiz-bank/1.0 (private game; github.com/SimplyNarwall/Voca-Music-Quiz)"
BASE = {
    "songTypes": "Original", "onlyWithPvs": "true", "pvServices": "NicoNicoDouga,Youtube",
    "fields": "PVs,Names,Artists", "lang": "English",
}


def get(params):
    url = API + "?" + urllib.parse.urlencode(params)
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=30) as r:
                time.sleep(1)
                return json.load(r)
        except Exception as e:  # network hiccup or rate limit: back off and retry
            print(f"  retrying after error: {e}", file=sys.stderr)
            time.sleep(5 * (attempt + 1))
    raise SystemExit("VocaDB kept failing, try again later")


def ids(item, service):
    pvs = [p for p in item.get("pvs", []) if p.get("service") == service and not p.get("disabled")]
    pvs.sort(key=lambda p: 0 if p.get("pvType") == "Original" else 1)
    out = []
    for p in pvs:
        if p["pvId"] not in out:
            out.append(p["pvId"])
    return out[:3]


def song(item, rank=None, sample=False):
    names = {n["language"]: n["value"] for n in item.get("names", []) if n.get("value")}
    romaji = names.get("Romaji")
    title = item.get("name") or item.get("defaultName")
    media = {"nico": ids(item, "NicoNicoDouga"), "yt": ids(item, "Youtube")}
    if not media["nico"] and not media["yt"]:
        return None

    def who(category):
        out = []
        for a in item.get("artists", []):
            if category in (a.get("categories") or "") and not a.get("isSupport"):
                name = (a.get("artist") or {}).get("name") or a.get("name")
                if name and name not in out:
                    out.append(name)
        return out

    return {
        "id": item["id"], "rank": rank, "sample": sample,
        "title": title, "original": item.get("defaultName"), "romaji": romaji,
        "names": sorted({n["value"] for n in item.get("names", []) if n.get("value")}),
        "artist": item.get("artistString"), "producers": who("Producer"), "vocalists": who("Vocalist"),
        "published": (item.get("publishDate") or "")[:10] or None,
        "lengthSeconds": item.get("lengthSeconds") or 0, "score": item.get("ratingScore") or 0,
        "media": media,
    }


def ranked(n):
    out = []
    for start in range(0, n, 100):
        print(f"ranked {start + 1}-{min(n, start + 100)}", file=sys.stderr)
        page = get({**BASE, "sort": "RatingScore", "start": start, "maxResults": min(100, n - start)})
        for k, item in enumerate(page["items"]):
            s = song(item, rank=start + k + 1)
            if s:
                out.append(s)
    return out


def random_sample(n, min_score):
    params = {**BASE, "sort": "AdditionDate", "maxResults": 1, "getTotalCount": "true"}
    if min_score:
        params["minScore"] = min_score
    total = get(params)["totalCount"]
    print(f"{total} songs to pick from", file=sys.stderr)
    out, seen = [], set()
    while len(out) < n:
        start = random.randrange(0, max(1, total - 10))
        page = get({**params, "start": start, "maxResults": 10, "getTotalCount": "false"})
        for item in page["items"]:
            s = song(item, sample=True)
            if s and s["id"] not in seen and len(out) < n:
                seen.add(s["id"])
                out.append(s)
        print(f"random {len(out)}/{n}", file=sys.stderr)
    return out


def upload(songs):
    worker = os.environ.get("VOCA_WORKER", "").rstrip("/")
    token = os.environ.get("VOCA_ADMIN_TOKEN", "")
    if not worker or not token:
        raise SystemExit("set VOCA_WORKER (e.g. https://voca-quiz.you.workers.dev) and VOCA_ADMIN_TOKEN first")
    for i in range(0, len(songs), 100):
        body = json.dumps({"songs": songs[i:i + 100]}).encode()
        req = urllib.request.Request(f"{worker}/api/bank/upload", data=body, method="POST", headers={
            "Content-Type": "application/json", "Authorization": f"Bearer {token}", "User-Agent": UA})
        with urllib.request.urlopen(req, timeout=60) as r:
            print(f"uploaded {i + 1}-{i + len(songs[i:i + 100])}: {r.read().decode()}", file=sys.stderr)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ranked", type=int, default=0, help="bank the top N originals by VocaDB rating (1500 covers hard)")
    ap.add_argument("--random", type=int, default=0, help="add N random songs to the random pool")
    ap.add_argument("--min-score", type=int, default=0, help="random pool: only songs with at least this VocaDB rating score")
    ap.add_argument("--out", help="also write the songs to this JSON file")
    ap.add_argument("--in", dest="infile", help="upload songs from a JSON file made with --out instead of asking VocaDB")
    ap.add_argument("--upload", action="store_true", help="send the songs to the worker")
    a = ap.parse_args()
    songs = json.load(open(a.infile)) if a.infile else []
    if a.ranked:
        songs += ranked(a.ranked)
    if a.random:
        songs += random_sample(a.random, a.min_score)
    if not songs:
        ap.print_help()
        return
    print(f"{len(songs)} songs", file=sys.stderr)
    if a.out:
        json.dump(songs, open(a.out, "w"), ensure_ascii=False, indent=1)
    if a.upload:
        upload(songs)


if __name__ == "__main__":
    main()
