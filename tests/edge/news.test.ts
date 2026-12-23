import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, findCoins, parseBinance, parseRss } from "../../supabase/functions/news/parse.ts";

test("coins are found by name or ticker, without everyday words", () => {
  const cases: Array<[string, boolean, string[]]> = [
    ["Zcash, Bitcoin Surge As Anthropic Highlights Post-Quantum Cryptography", false, ["ZEC", "BTC", "ANTB"]],
    ["Bitcoin Cash miners leave", false, ["BCH"]],
    ["UAE investor exits 49% WLFI stake ahead of US probes: Report", false, ["WLFI"]],
    ["Emirati Royal Gives Away 49% Stake in Trump-Backed World Liberty Financial", false, ["WLFI"]],
    ["US lawmakers urge crypto, banks to go post-quantum in 'no-fail mission'", false, []],
    ["VanEck joins race ahead of GENIUS Act rollout", false, []],
    ["Bitcoiners say an NFT is NOT dead", false, []],
    ["Binance Will Delist PNUT on 2026-12-16", true, ["PNUT"]],
    ["Binance Will Delist PNUT, ACT, OLDCOIN on 2026-12-16", true, ["ACT", "PNUT", "OLDCOIN"]],
    ["Binance Margin Will Delist INIT on 2026-12-22", true, ["INIT"]],
    ["Binance Futures Will Apply Last Price Protected Mechanism on USDⓈ-Margined INITUSDT Perpetual Contract", true, ["INIT"]],
    ["Binance Will List Brandnew (BRNW) with Seed Tag Applied", true, ["BRNW"]],
    ["Notice of Removal of Spot Trading Pairs - 2026-12-18", true, []],
  ];
  for (const [title, official, want] of cases) assert.deepEqual(findCoins(title, official), want, title);
});

test("types: only a real spot delisting counts as one", () => {
  assert.equal(classify("Binance Will Delist PNUT on 2026-12-16", true), "delisting");
  assert.equal(classify("Binance Futures Will Delist USDⓈ-M FLEXUSDT TradFi Perpetual Contract", true), "other");
  assert.equal(classify("Binance Margin Will Delist INIT on 2026-12-22", true), "other");
  assert.equal(classify("Binance Will List Brandnew (BRNW)", true), "listing");
  assert.equal(classify("Paribu puts hot wallet theft at $13.6M as withdrawals resume", false), "security");
  assert.equal(classify("Galaxy Digital Must Pay BitGo $100M, judge rules", false), "legal");
  assert.equal(classify("Swedish Prosecutors Target Crypto Casino", false), "legal");
  assert.equal(classify("Ten sec of fame", false), "other");
  assert.equal(classify("Five of the Best-Performing Crypto Stocks of 2026", false), "other");
});

test("feeds: entities decoded, tracking removed, unsafe or broken entries dropped", () => {
  const xml = `<rss><channel><title>Site</title>
    <item><title>Tom Lee&#39;s &amp; co</title><link><![CDATA[https://x.com/a?utm_source=rss]]></link><pubDate>Wed, 23 Dec 2026 12:54:54 +0000</pubDate></item>
    <item>
      <title>Bad link</title><link>javascript:alert(1)</link><pubDate>Wed, 23 Dec 2026 12:54:54 +0000</pubDate></item>
    <item><title>No date</title><link>https://x.com/b</link></item></channel></rss>`;
  assert.deepEqual(parseRss("S", xml), [{
    source: "S", url: "https://x.com/a", title: "Tom Lee's & co", published_at: "2026-12-23T12:54:54.000Z", kind: "other", coins: [],
  }]);
  const article = { title: "Binance Will Delist PNUT on 2026-12-16", code: "22be", releaseDate: Date.UTC(2026, 11, 15, 17, 13) };
  const items = parseBinance({ data: { catalogs: [{ catalogId: 161, articles: [article] }, { catalogId: 93, articles: [article] }] } });
  assert.equal(items.length, 1);
  assert.equal(items[0].url, "https://www.binance.com/en/support/announcement/detail/22be");
  assert.throws(() => parseBinance({}));
});
