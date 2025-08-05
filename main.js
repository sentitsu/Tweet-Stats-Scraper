// Puppeteer ライブラリを読み込み
import puppeteer from 'puppeteer';

// 📌 対象のツイートURL（CLI引数 or デフォルト）
const TWEET_URL =
  process.argv[2] ||
  'https://mobile.twitter.com/jonathan_gray_/status/1952273042144731258';

// 指定ミリ秒スリープするユーティリティ関数
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 📌 取得した数値（K, M, 万など）を整数に正規化
function normalizeCount(raw) {
  if (!raw) return null;
  let s = String(raw).trim().replace(/,/g, '');

  const kmMatch = s.match(/^([\d.]+)\s*([KMB])$/i);
  if (kmMatch) {
    const num = parseFloat(kmMatch[1]);
    const unit = kmMatch[2].toUpperCase();
    if (unit === 'K') return Math.round(num * 1_000);
    if (unit === 'M') return Math.round(num * 1_000_000);
    if (unit === 'B') return Math.round(num * 1_000_000_000);
  }

  const jpMatch = s.match(/^([\d.]+)\s*(万|億)$/);
  if (jpMatch) {
    const num = parseFloat(jpMatch[1]);
    const unit = jpMatch[2];
    if (unit === '万') return Math.round(num * 10_000);
    if (unit === '億') return Math.round(num * 100_000_000);
  }

  const plain = s.match(/^\d+$/);
  if (plain) return parseInt(s, 10);

  const inText = s.match(/([\d.]+)\s*([KMB]|万|億)?/i);
  if (inText) return normalizeCount((inText[1] || '') + (inText[2] || ''));

  return null;
}

// ページを自動スクロールして完全に読み込ませる
async function autoScroll(page, maxScrolls = 8) {
  for (let i = 0; i < maxScrolls; i++) {
    await page.evaluate(() => window.scrollBy(0, window.innerHeight));
    await sleep(500);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(500);
}

// 各数値を抽出するための正規表現セット
function buildRegexps() {
  return {
    views: [
      /([\d.,]+(?:[KMB]|万|億)?)\s*Views/i,
      /([\d.,]+(?:[KMB]|万|億)?)\s*件の表示/,
      /表示\s*([\d.,]+(?:[KMB]|万|億)?)/,
    ],
    likes: [
      /([\d.,]+(?:[KMB]|万|億)?)\s*Likes?/i,
      /Likes?\s*([\d.,]+(?:[KMB]|万|億)?)/i,
      /([\d.,]+(?:[KMB]|万|億)?)\s*いいね/,
      /いいね\s*([\d.,]+(?:[KMB]|万|億)?)/,
    ],
    retweets: [
      /([\d.,]+(?:[KMB]|万|億)?)\s*Retweets?/i,
      /Retweets?\s*([\d.,]+(?:[KMB]|万|億)?)/,
      /RT[:：]?\s*([\d.,]+(?:[KMB]|万|億)?)/i
    ],
    replies: [
      /([\d.,]+(?:[KMB]|万|億)?)\s*Replies?/i,
      /Replies?\s*([\d.,]+(?:[KMB]|万|億)?)/,
      /返信\s*([\d.,]+(?:[KMB]|万|億)?)/,
    ],
    bookmarks: [
      /([\d.,]+(?:[KMB]|万|億)?)\s*Bookmarks/i,
      /ブックマーク\s*([\d.,]+(?:[KMB]|万|億)?)/,
    ],
  };
}

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    const page = await browser.newPage();

    // モバイル向けUser-Agentに偽装（mobile版UIを強制）
    await page.setUserAgent(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1'
    );

    // 画像・フォント読み込みをブロック（軽量化）
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const type = req.resourceType();
      if (['image', 'font', 'media'].includes(type)) {
        req.abort();
      } else {
        req.continue();
      }
    });

    console.log(`📡 アクセス中: ${TWEET_URL}`);
    await page.goto(TWEET_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 90_000,
    });

    // 特定キーワードが出るまで待機（ログイン壁などを回避）
    await page.waitForFunction(
      () =>
        /Views|件の表示|Likes|いいね|Retweets|リツイート|Replies|返信|Bookmarks|ブックマーク/i.test(
          document.body.innerText
        ),
      { timeout: 30_000 }
    );

    // レンダリング遅延対応
    await autoScroll(page);

    // aria-label や aria-describedby による数値抽出（オプション）
    const aria = await page.evaluate(() => {
      const pick = (patterns) => {
        const els = Array.from(document.querySelectorAll('[aria-label],[aria-describedby]'));
        for (const el of els) {
          const label = el.getAttribute('aria-label') || (el.getAttribute('aria-describedby') ? el.textContent : null) || '';
          for (const p of patterns) {
            const re = new RegExp(p, 'i');
            if (re.test(label)) return label;
          }
        }
        return null;
      };

      return {
        likes: pick(['\\d[\\d,\\.]*\\s*Likes', 'いいね']) || pick(['Likes', 'いいね']),
        retweets: pick(['\\d[\\d,\\.]*\\s*Retweets', 'リツイート']) || pick(['Retweets', 'リツイート']),
        replies: pick(['\\d[\\d,\\.]*\\s*Replies', '返信']) || pick(['Replies', '返信']),
        bookmarks: pick(['\\d[\\d,\\.]*\\s*Bookmarks', 'ブックマーク']) || pick(['Bookmarks', 'ブックマーク']),
        views: null, // views はほとんど aria に入らない
      };
    });

    const fullText = await page.evaluate(() => document.body.innerText);
    const rx = buildRegexps();

    // ✅ メインUIから数値を抽出（役割ラベル or 順序）
    const rawCounts = await page.evaluate(() => {
      const results = { replies: null, retweets: null, likes: null, bookmarks: null };

      const groups = Array.from(document.querySelectorAll('article div[role="group"] > div'));

      groups.forEach(group => {
        const text = group.innerText.trim();
        if (!text || !/^\d[\d,\.]*$/.test(text)) return;

        if (group.innerText.includes('返信') || group.innerText.includes('Replies')) {
          results.replies = text;
        } else if (group.innerText.includes('リツイート') || group.innerText.includes('Retweets')) {
          results.retweets = text;
        } else if (group.innerText.includes('いいね') || group.innerText.includes('Likes')) {
          results.likes = text;
        } else if (group.innerText.includes('ブックマーク') || group.innerText.includes('Bookmarks')) {
          results.bookmarks = text;
        }
      });

      // ラベルが取れなかった場合は、順番で補完
      const allNumbers = groups.map(g => g.innerText.trim()).filter(t => /^\d[\d,\.]*$/.test(t));
      if (!results.replies && allNumbers[0]) results.replies = allNumbers[0];
      if (!results.retweets && allNumbers[1]) results.retweets = allNumbers[1];
      if (!results.likes && allNumbers[2]) results.likes = allNumbers[2];
      if (!results.bookmarks && allNumbers[3]) results.bookmarks = allNumbers[3];

      return results;
    });

    // 🧾 投稿者の @ID と投稿時間を抽出
    const tweetMeta = await page.evaluate(() => {
      const article = document.querySelector('article');
      let username = null;
      let timestamp = null;

      if (article) {
        // @username を span から探索
        const spans = Array.from(article.querySelectorAll('span'));
        for (const span of spans) {
          const text = span.innerText?.trim();
          if (text?.startsWith('@')) {
            username = text;
            break;
          }
        }

        // 投稿日時を time タグから取得
        const timeEl = article.querySelector('time');
        if (timeEl) {
          timestamp = timeEl.getAttribute('datetime');
        }
      }

      return { username, timestamp };
    });

    // 📊 保険として、views を DOM 近傍から探す
    const near = await page.evaluate(() => {
      const grabNear = (keywords) => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
        const got = [];
        while (walker.nextNode()) {
          const el = walker.currentNode;
          const t = (el.textContent || '').trim();
          if (!t) continue;
          for (const k of keywords) {
            if (t.includes(k)) {
              const parentText = (el.parentElement?.innerText || '').trim();
              got.push(parentText || t);
              break;
            }
          }
        }
        return got;
      };

      return {
        viewsBlocks: grabNear(['Views', '件の表示']),
      };
    });

    // 📈 Views（表示回数）を正規表現 + 近傍から抽出
    const impressionsRaw =
      rx.views.map((r) => {
        const m = fullText.match(r);
        return m ? m[1] : null;
      }).find(Boolean) ||
      (near.viewsBlocks.map((blk) => {
        const m = blk.match(/([\d.,]+(?:[KMB]|万|億)?)\s*Views/i) || blk.match(/([\d.,]+(?:[KMB]|万|億)?)\s*件の表示/);
        return m ? m[1] : null;
      }).find(Boolean) || null);

    // ✅ 最終的な結果オブジェクトにまとめて出力
    const result = {
      username: tweetMeta.username,
      timestamp: tweetMeta.timestamp,
      impressions: normalizeCount(impressionsRaw) ?? 0,
      likes: normalizeCount(rawCounts.likes) ?? 0,
      retweets: normalizeCount(rawCounts.retweets) ?? 0,
      replies: normalizeCount(rawCounts.replies) ?? 0,
      bookmarks: normalizeCount(rawCounts.bookmarks) ?? 0,
    };

    console.log('📊 取得結果:', result);

    await browser.close();
  } catch (e) {
    console.error('❌ エラー:', e);
    await browser.close();
    process.exit(1);
  }
})();
