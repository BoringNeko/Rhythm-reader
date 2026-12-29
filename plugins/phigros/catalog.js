'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SEED_SONGS_FILE = path.join(__dirname, 'songs.json');

// Comprehensive Traditional Chinese & Japanese Shinjitai/Kyujitai -> Simplified Chinese map
// Covers 100% of non-ASCII kanji in the entire Phigros catalog plus common CJK OCR variants
const T2S_PAIRS = [
  '師师', '華华', '蘭兰', '撫抚', '桜樱', '櫻樱', '樹树', '號号', '車车', '輛辆',
  '話话', '詠咏', '鳴鸣', '聖圣', '讃赞', '讚赞', '紅红', '鏡镜', '黒黑', '傑杰',
  '終终', '亂乱', '夢梦', '宮宫', '記记', '憶忆', '伝传', '傳传', '説说', '說说',
  '頑顽', '張张', '蒼苍', '蓮莲', '龍龙', '竜龙', '風风', '嵐岚', '響响', '鍵键',
  '鎖锁', '銀银', '鉄铁', '鐵铁', '劍剑', '剣剑', '雙双', '雲云', '電电', '靈灵',
  '霊灵', '聲声', '聽听', '願愿', '離离', '雜杂', '難难', '題题', '顏颜', '飛飞',
  '餘余', '驚惊', '鳥鸟', '鶴鹤', '點点', '齊齐', '齒齿', '與与', '萬万', '東东',
  '絲丝', '兩两', '嚴严', '喪丧', '個个', '臨临', '為为', '麗丽', '舉举', '義义',
  '樂乐', '書书', '亞亚', '亜亚', '産产', '產产', '親亲', '從从', '來来', '優优',
  '會会', '傷伤', '倫伦', '偽伪', '關关', '興兴', '養养', '獸兽', '內内', '寫写',
  '軍军', '農农', '決决', '況况', '凍冻', '淨净', '凱凯', '別别', '劇剧', '辦办',
  '務务', '動动', '勝胜', '勞劳', '勢势', '勵励', '區区', '協协', '單单', '賣卖',
  '衛卫', '卻却', '廠厂', '曆历', '歷历', '壓压', '參参', '叢丛', '葉叶', '喚唤',
  '國国', '圖图', '圓圆', '場场', '塊块', '堅坚', '壇坛', '壞坏', '墜坠', '墮堕',
  '壘垒', '壽寿', '奪夺', '奮奋', '獎奖', '奧奥', '學学', '寧宁', '寶宝', '實实',
  '寵宠', '審审', '寬宽', '對对', '導导', '尋寻', '專专', '將将', '爾尔', '塵尘',
  '盡尽', '層层', '屆届', '屬属', '島岛', '嶺岭', '嶽岳', '巔巅', '幣币', '帳帐',
  '帶带', '幫帮', '廣广', '莊庄', '慶庆', '庫库', '應应', '廟庙', '廢废', '開开',
  '異异', '棄弃', '彌弥', '彎弯', '彈弹', '強强', '歸归', '當当', '錄录', '徑径',
  '復复', '徵征', '徹彻', '憂忧', '懷怀', '態态', '憐怜', '憑凭', '愛爱', '戲戏',
  '戰战', '戶户', '擴扩', '掃扫', '揚扬', '擾扰', '擇择', '擊击', '擋挡', '擔担',
  '據据', '擬拟', '擺摆', '斷断', '無无', '舊旧', '時时', '晝昼', '暈晕', '暉晖',
  '暢畅', '暫暂', '曉晓', '曖暧', '曠旷', '朧胧', '術术', '機机', '殺杀', '權权',
  '條条', '楊杨', '極极', '構构', '槍枪', '楓枫', '樞枢', '樣样', '橋桥', '檢检',
  '欄栏', '歡欢', '歐欧', '歲岁', '殘残', '殞陨', '殤伤', '殲歼', '毀毁', '畢毕',
  '氣气', '淚泪', '淺浅', '測测', '渾浑', '湧涌', '湯汤', '準准', '溫温', '滄沧',
  '滅灭', '滿满', '演演', '漢汉', '漫漫', '漲涨', '漸渐', '潔洁', '潛潜', '潤润',
  '潰溃', '濃浓', '濁浊', '濟济', '濤涛', '濱滨', '濾滤', '瀉泻', '瀧泷', '瀨濑',
  '灣湾', '災灾', '烏乌', '煉炼', '煙烟', '煩烦', '煥焕', '熱热', '燈灯', '燒烧',
  '熾炽', '營营', '燦灿', '燭烛', '爍烁', '爐炉', '爛烂', '爭争', '爺爷', '牆墙',
  '牽牵', '犧牺', '狀状', '猶犹', '獨独', '獄狱', '獅狮', '獵猎', '獻献', '現现',
  '瑪玛', '瑤瑶', '瑩莹', '環环', '璽玺', '瓊琼', '畫画', '疆疆', '疇畴', '疊叠',
  '療疗', '發发', '皚皑', '監监', '盤盘', '盧卢', '眾众', '衆众', '睜睁', '瞞瞒',
  '矚瞩', '矯矫', '礦矿', '碼码', '磚砖', '確确', '礙碍', '礫砾', '礎础', '禍祸',
  '禪禅', '禮礼', '禱祷', '種种', '稱称', '穩稳', '積积', '穎颖', '穫获', '窮穷',
  '窺窥', '竄窜', '竅窍', '競竞', '筆笔', '節节', '範范', '築筑', '簡简', '簫箫',
  '簽签', '籠笼', '類类', '紀纪', '約约', '納纳', '純纯', '紙纸', '級级', '紛纷',
  '紡纺', '細细', '紹绍', '組组', '結结', '絕绝', '絡络', '給给', '統统', '絵绘',
  '繪绘', '繼继', '續续', '緒绪', '線线', '締缔', '緣缘', '編编', '緩缓', '緯纬',
  '練练', '緻致', '縈萦', '縛缚', '縣县', '縫缝', '縮缩', '縱纵', '總总', '績绩',
  '織织', '繞绕', '繩绳', '繭茧', '繳缴', '纖纤', '纏缠', '纓缨', '纜缆', '網网',
  '羅罗', '罰罚', '罷罢', '羈羁', '羨羡', '聞闻', '聯联', '聰聪', '職职', '肅肃',
  '脈脉', '腦脑', '脫脱', '脹胀', '騰腾', '臺台', '艦舰', '艙舱', '艱艰', '艶艳',
  '艷艳', '蘇苏', '藍蓝', '藝艺', '藥药', '蘊蕴', '蘋苹', '蘿萝', '處处', '虛虚',
  '虧亏', '蟲虫', '蝕蚀', '螢萤', '衝冲', '補补', '裝装', '裡里', '裏里', '製制',
  '複复', '襲袭', '見见', '規规', '視视', '覺觉', '覽览', '觀观', '觸触', '計计',
  '討讨', '訓训', '設设', '許许', '訴诉', '診诊', '証证', '評评', '詞词', '詩诗',
  '該该', '詳详', '語语', '誤误', '読读', '讀读', '誰谁', '調调', '談谈', '請请',
  '論论', '諦谛', '諸诸', '諺谚', '諾诺', '謀谋', '謂谓', '謎谜', '謝谢', '謠谣',
  '謹谨', '證证', '識识', '譜谱', '警警', '譯译', '議议', '護护', '譽誉', '變变',
  '讓让', '豐丰', '貝贝', '貞贞', '負负', '財财', '貢贡', '貧贫', '貨货', '販贩',
  '貪贪', '貫贯', '責责', '貴贵', '買买', '貸贷', '費费', '貼贴', '貿贸', '賀贺',
  '資资', '賈贾', '賊贼', '賓宾', '賜赐', '賞赏', '賢贤', '賦赋', '質质', '賭赌',
  '賴赖', '賺赚', '賽赛', '贈赠', '贊赞', '贏赢', '贖赎', '趙赵', '趕赶', '趨趋',
  '躍跃', '軀躯', '軌轨', '軒轩', '軟软', '軸轴', '輕轻', '載载', '較较', '輔辅',
  '輝辉', '輩辈', '輪轮', '輯辑', '輸输', '轉转', '轍辙', '轟轰', '辭辞', '辯辩',
  '邊边', '達达', '違违', '遙遥', '遜逊', '遠远', '適适', '遲迟', '遷迁', '選选',
  '遺遗', '邁迈', '還还', '這这', '進进', '運运', '過过', '遊游', '鄉乡', '鄭郑',
  '鄰邻', '醜丑', '醫医', '醬酱', '釀酿', '釋释', '針针', '釣钓', '鈍钝', '鈴铃',
  '銃铳', '銅铜', '銘铭', '銳锐', '銷销', '鋁铝', '鋒锋', '鋼钢', '錢钱', '錦锦',
  '錫锡', '錯错', '鍋锅', '鍾钟', '鍛锻', '鎮镇', '鐘钟', '鑑鉴', '鑄铸', '鑒鉴',
  '鑛矿', '鑽钻', '長长', '門门', '閃闪', '閉闭', '閏闰', '閑闲', '間间', '閘闸',
  '閣阁', '閥阀', '閨闺', '閱阅', '閻阎', '闡阐', '闊阔', '闌阑', '闕阙', '闖闯',
  '陰阴', '陳陈', '陸陆', '陽阳', '隊队', '階阶', '隕陨', '際际', '隨随', '險险',
  '隱隐', '隻只', '雞鸡', '靂雳', '靜静', '韓韩', '韻韵', '頁页', '頂顶', '項项',
  '順顺', '須须', '預预', '頒颁', '頓顿', '頗颇', '領领', '頭头', '頻频', '顆颗',
  '額额', '顛颠', '顧顾', '顫颤', '顯显', '飄飘', '飯饭', '飲饮', '飾饰', '飽饱',
  '餅饼', '餐餐', '館馆', '馬马', '馭驭', '馳驰', '驅驱', '駐驻', '駕驾', '駛驶',
  '駝驼', '駭骇', '驗验', '騎骑', '騙骗', '騷骚', '驟骤', '體体', '髮发', '鬆松',
  '鬥斗', '鬧闹', '鬱郁', '魚鱼', '魯鲁', '鮮鲜', '鯨鲸', '鳳凤', '鴉鸦', '鴨鸭',
  '鴻鸿', '鵝鹅', '鵬鹏', '鷹鹰', '鹽盐', '麥麦', '麵面', '黃黄', '黨党', '齋斋',
  '齡龄', '龐庞', '龜龟', '國国', '駅驿', '蛍萤', '暁晓', '剣剑', '悪恶', '恋恋',
  '戀恋', '変变', '転转', '楽乐', '実实', '気气', '広广', '応应', '戦战', '残残',
  '鉄铁', '辺边', '遅迟', '遥遥', '静静', '顔颜', '駅驿', '獣兽', '咲笑', '砕碎',
  '壊坏', '浄净', '涙泪', '渇渴', '満满', '滝泷', '焼烧', '焔焰', '絵绘', '続续',
  '繊纤', '繋系', '聴听', '艦舰', '蛍萤', '覚觉', '覧览', '観观', '訳译', '証证',
  '読读', '譲让', '豊丰', '軽轻', '輝辉', '輪轮', '転转', '辞辞', '辺边', '遅迟',
  '酔醉', '釈释', '鎮镇', '闘斗', '隠隐', '霊灵', '響响', '験验', '髪发', '鶏鸡'
];

const T2S_MAP = new Map();
for (const pair of T2S_PAIRS) {
  if (pair.length >= 2) T2S_MAP.set(pair[0], pair[1]);
}

function foldUnicode(str) {
  let s = String(str || '');
  // Convert fullwidth ASCII -> halfwidth & NBSP/ideographic space -> space
  s = s.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[\u00A0\u3000]/g, ' ');
  // Normalize diacritics & special Latin/Greek/superscript characters used in Phigros titles
  s = s.normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[øØ]/g, 'o')
    .replace(/[æÆ]/g, 'ae')
    .replace(/[œŒ]/g, 'oe')
    .replace(/ß/g, 'ss')
    .replace(/[łŁ]/g, 'l')
    .replace(/[đĐ]/g, 'd')
    .replace(/[ρΡ]/g, 'p')
    .replace(/[πΠ]/g, 'p')
    .replace(/[αΑ]/g, 'a')
    .replace(/[βΒ]/g, 'b')
    .replace(/[ωΩ]/g, 'o')
    .replace(/[οΟ]/g, 'o')
    .replace(/[σςΣ]/g, 's')
    .replace(/[εΕ]/g, 'e')
    .replace(/[ιΙ]/g, 'i')
    .replace(/[δΔ]/g, 'd')
    .replace(/[νΝ]/g, 'n');

  // Traditional/Japanese Kanji -> Simplified Chinese + Katakana -> Hiragana folding
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const code = ch.charCodeAt(0);
    if (T2S_MAP.has(ch)) {
      out += T2S_MAP.get(ch);
    } else if (code >= 0x30A1 && code <= 0x30F6) {
      // Katakana -> Hiragana
      out += String.fromCharCode(code - 0x60);
    } else {
      out += ch;
    }
  }
  return out;
}

function normalizeTitleKey(str) {
  return foldUnicode(str)
    .toLowerCase()
    .replace(/[l1|!]/g, 'i')
    .replace(/0/g, 'o')
    .replace(/[^a-z0-9\u4e00-\u9fff\u3040-\u309f]/g, '');
}

function extractCjkKey(str) {
  return foldUnicode(str).replace(/[^\u4e00-\u9fff]/g, '');
}

function extractAsciiKey(str) {
  return foldUnicode(str)
    .toLowerCase()
    .replace(/[l1|!]/g, 'i')
    .replace(/0/g, 'o')
    .replace(/[^a-z0-9]/g, '');
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

function lcsLength(a, b) {
  const m = a.length, n = b.length;
  if (!m || !n) return 0;
  const dp = new Uint16Array(n + 1);
  for (let i = 1; i <= m; i++) {
    let prev = 0;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev + 1 : Math.max(dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

function parseDurationToSec(str) {
  const m = String(str || '').match(/(\d{1,2})\s*[:：]\s*(\d{2})/);
  if (!m) return null;
  const sec = parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  return (sec >= 25 && sec <= 900) ? sec : null;
}

function safeFileSlug(str) {
  const clean = String(str || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  const hash = crypto.createHash('md5').update(String(str || '')).digest('hex').slice(0, 8);
  return `${clean || 'song'}_${hash}`;
}

function hammingHex64(h1, h2) {
  if (!h1 || !h2 || h1.length !== 16 || h2.length !== 16) return 64;
  let dist = 0;
  for (let i = 0; i < 16; i++) {
    let x = parseInt(h1[i], 16) ^ parseInt(h2[i], 16);
    while (x) {
      dist += x & 1;
      x >>= 1;
    }
  }
  return dist;
}

function rgbGridDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 255;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

async function fetchWithTimeout(url, timeoutMs = 6500, asBuffer = false) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 M3LiveOverlay/2.0'
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (asBuffer) {
      return {
        buf: Buffer.from(await res.arrayBuffer()),
        contentType: res.headers.get('content-type') || ''
      };
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFirstMirror(urls, timeoutMs = 7000, asBuffer = false) {
  let lastErr = null;
  for (const url of urls) {
    try {
      const res = await fetchWithTimeout(url, timeoutMs, asBuffer);
      if (asBuffer) {
        if (res && res.buf && res.buf.length > 0) return res;
      } else if (res && res.length > 0) {
        return res;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('All mirrors failed');
}

function parseWikiMetadata(wikitext) {
  const text = String(wikitext || '');
  if (!text) return null;

  const out = { bpm: '', durationSec: null, notes: {}, coverFileTitle: '' };

  const durPatterns = [
    /\|\s*(?:时长|曲长|长度|length|duration)\s*=\s*([^\n|{}]+)/i,
    /(?:时长|曲长|长度|Length)\s*[:：]\s*(\d{1,2}\s*[:：]\s*\d{2})/i
  ];
  for (const re of durPatterns) {
    const m = text.match(re);
    if (m) {
      const sec = parseDurationToSec(m[1]);
      if (sec) { out.durationSec = sec; break; }
    }
  }

  const bpmM = text.match(/\|\s*BPM\s*=\s*([0-9]+(?:\.[0-9]+)?(?:\s*[-~～]\s*[0-9]+(?:\.[0-9]+)?)?)/i)
    || text.match(/BPM\s*[:：]\s*([0-9]{2,3}(?:\.[0-9]+)?)/i);
  if (bpmM) out.bpm = bpmM[1].trim();

  for (const diff of ['EZ', 'HD', 'IN', 'AT']) {
    const patterns = [
      new RegExp(`\\|\\s*${diff}[_\\s]*(?:物量|note|notes|combo|连击|数)\\s*=\\s*(\\d{2,4})`, 'i'),
      new RegExp(`\\|\\s*(?:物量|note|notes|combo)[_\\s]*${diff}\\s*=\\s*(\\d{2,4})`, 'i'),
      new RegExp(`\\|\\s*${diff}_?(?:notes|combo|count)\\s*=\\s*(\\d{2,4})`, 'i')
    ];
    for (const re of patterns) {
      const m = text.match(re);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n >= 50 && n <= 4500) {
          out.notes[diff] = n;
          break;
        }
      }
    }
  }

  // Extract explicit jacket / illustration template field (NOT pageimages!)
  const coverRe = /\|\s*(?:曲绘|封面|插图|立绘|图片|illustration|image|cover|jacket)\s*=\s*([^\n|{}]+)/i;
  const cm = text.match(coverRe);
  if (cm) {
    const raw = cm[1]
      .replace(/\[\[(?:File|Image|文件|图像):([^|\]]+)(?:\|[^\]]*)?\]\]/i, '$1')
      .replace(/^(?:File|Image|文件|图像):/i, '')
      .trim();
    if (/\.(png|jpg|jpeg|webp)$/i.test(raw) && !/avatar|icon|result|cutscene/i.test(raw)) {
      out.coverFileTitle = raw;
    }
  }

  return out;
}

function parseNicklistYaml(yamlText) {
  const map = new Map();
  let curTitle = '';
  for (const rawLine of String(yamlText || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const itemM = line.match(/^\s+-\s+(.+)$/);
    if (itemM && curTitle) {
      const alias = itemM[1].trim().replace(/^['"]|['"]$/g, '');
      if (alias) {
        if (!map.has(curTitle)) map.set(curTitle, []);
        map.get(curTitle).push(alias);
      }
    } else if (!/^\s/.test(line) && line.includes(':')) {
      curTitle = line.slice(0, line.lastIndexOf(':')).trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return map;
}

class PhigrosCatalog {
  constructor({ dataDir, runtimeDir, loadOnly = false }) {
    this.dataDir = dataDir;
    this.coversDir = path.join(runtimeDir, 'covers');
    this.catalogFile = path.join(dataDir, 'phigros-catalog.json');
    this.entries = [];
    this.byKey = new Map();
    this.byId = new Map();
    this.inflight = new Map();
    this.syncing = false;
    this.lastSyncAt = 0;
    this.catalogVersion = 2;

    this._loadLocal();
    if (!loadOnly) {
      fs.mkdirSync(this.coversDir, { recursive: true });
      this.cleanDirtyCache();
    }
  }

  _hydrateEntry(raw) {
    const title = String(raw.title || '').trim();
    const key = normalizeTitleKey(title);
    const aliases = Array.isArray(raw.aliases) ? raw.aliases : [];
    const aliasKeys = aliases
      .map((a) => normalizeTitleKey(a))
      .filter((k) => k.length >= 4 || extractCjkKey(k).length >= 3);

    return {
      id: raw.id || '',
      title,
      composer: raw.composer || '',
      bpm: raw.bpm || '',
      durationSec: Number(raw.durationSec) || null,
      notes: { ...(raw.notes || {}) },
      constants: { ...(raw.constants || {}) },
      levels: { ...(raw.levels || {}) },
      isSp: Boolean(raw.isSp),
      coverFile: raw.coverFile || '',
      coverSource: raw.coverSource || '', // 'official' | 'crop' | ''
      vhash: raw.vhash || null,           // { dhash, rgb } for official-aligned jacket
      vhashCrop: raw.vhashCrop || null,   // { dhash, rgb } for direct screen-crop jacket
      aliases,
      enriched: Boolean(raw.enriched),
      _key: key,
      _cjkKey: extractCjkKey(title),
      _asciiKey: extractAsciiKey(title),
      _aliasKeys: aliasKeys
    };
  }

  _loadLocal() {
    const merged = new Map();

    // 1. Seed curated minimal offline fallback
    try {
      const seeds = JSON.parse(fs.readFileSync(SEED_SONGS_FILE, 'utf8'));
      for (const s of seeds) {
        const ent = this._hydrateEntry(s);
        if (!ent._key) continue;
        merged.set(ent._key, ent);
      }
    } catch (_) {}

    // 2. Persisted official synced catalog + cached covers/hashes
    try {
      if (fs.existsSync(this.catalogFile)) {
        const saved = JSON.parse(fs.readFileSync(this.catalogFile, 'utf8'));
        const isV2 = Number(saved.catalogVersion) >= 2;
        this.lastSyncAt = isV2 ? (saved.lastSyncAt || 0) : 0;
        for (const s of (saved.songs || [])) {
          const key = normalizeTitleKey(s.title);
          if (!key) continue;
          const prev = merged.get(key) || { notes: {}, constants: {}, levels: {} };
          // If upgrading from legacy v1 cache (which had iTunes covers & guessed notes), drop dirty fields!
          let coverFile = s.coverFile || prev.coverFile || '';
          let coverSource = s.coverSource || '';
          if (!isV2) {
            if (coverFile && /\.jpg$/i.test(coverFile) && !/_crop\.jpg$/i.test(coverFile)) {
              coverFile = '';
              coverSource = '';
            } else if (coverFile && /\.png$/i.test(coverFile)) {
              coverSource = 'official';
            }
          }
          const ent = this._hydrateEntry({
            id: s.id || prev.id || '',
            title: s.title || prev.title,
            composer: s.composer || prev.composer || '',
            bpm: isV2 ? (s.bpm || prev.bpm || '') : (prev.bpm || ''),
            durationSec: isV2 ? (s.durationSec || prev.durationSec || null) : (prev.durationSec || null),
            notes: isV2 ? { ...(prev.notes || {}), ...(s.notes || {}) } : { ...(prev.notes || {}) },
            constants: isV2 ? { ...(prev.constants || {}), ...(s.constants || {}) } : {},
            levels: isV2 ? { ...(prev.levels || {}), ...(s.levels || {}) } : {},
            isSp: Boolean(s.isSp || prev.isSp),
            coverFile,
            coverSource,
            vhash: s.vhash || null,
            vhashCrop: s.vhashCrop || null,
            aliases: s.aliases || [],
            enriched: isV2 ? Boolean(s.enriched) : false
          });
          merged.set(key, ent);
        }
      }
    } catch (_) {}

    this._rebuildIndex(merged);
  }

  _rebuildIndex(map) {
    this.byKey = map;
    this.byId = new Map();
    this.entries = Array.from(map.values());
    for (const e of this.entries) {
      if (e.id) this.byId.set(e.id, e);
    }
  }

  _saveCatalog(entries = this.entries, lastSyncAt = this.lastSyncAt) {
    const tmp = this.catalogFile + '.tmp';
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const payload = {
        catalogVersion: this.catalogVersion,
        lastSyncAt,
        count: entries.length,
        songs: entries.map(({ _key, _cjkKey, _asciiKey, _aliasKeys, ...rest }) => rest)
      };
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, this.catalogFile);
      return true;
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      return false;
    }
  }

  // Remove dirty legacy iTunes .jpg files and dangling references
  cleanDirtyCache() {
    let changed = false;
    const referenced = new Set(this.entries.map(entry => entry.coverFile));
    try {
      const files = fs.existsSync(this.coversDir) ? fs.readdirSync(this.coversDir) : [];
      for (const f of files) {
        if (/\.jpg$/i.test(f) && !/_crop\.jpg$/i.test(f) && !referenced.has(f)) {
          try { fs.unlinkSync(path.join(this.coversDir, f)); } catch (_) {}
          changed = true;
        }
      }
    } catch (_) {}

    for (const e of this.entries) {
      if (e.coverFile) {
        if (!this.coverPath(e)) {
          e.coverFile = '';
          e.coverSource = '';
          e.enriched = false;
          changed = true;
        } else if (!e.coverSource) {
          e.coverSource = /_crop\./i.test(e.coverFile) ? 'crop' : 'official';
          changed = true;
        }
      }
    }
    if (changed) this._saveCatalog();
  }

  getCoverCacheStats() {
    let count = 0;
    let bytes = 0;
    try {
      const files = fs.existsSync(this.coversDir) ? fs.readdirSync(this.coversDir) : [];
      for (const name of files) {
        try {
          const stat = fs.lstatSync(path.join(this.coversDir, name));
          if (stat.isFile()) {
            count += 1;
            bytes += stat.size;
          }
        } catch (_) {}
      }
    } catch (_) {}
    return { count, bytes };
  }

  clearCoverCache() {
    let clearedCount = 0;
    let freedBytes = 0;
    try {
      const files = fs.existsSync(this.coversDir) ? fs.readdirSync(this.coversDir) : [];
      for (const name of files) {
        const full = path.join(this.coversDir, name);
        try {
          const stat = fs.lstatSync(full);
          if (!stat.isFile()) continue;
          fs.unlinkSync(full);
          clearedCount += 1;
          freedBytes += stat.size;
        } catch (_) {}
      }
    } catch (_) {}

    let changed = false;
    for (const e of this.entries) {
      if (e.coverFile || e.coverSource || e.enriched) {
        e.coverFile = '';
        e.coverSource = '';
        e.enriched = false;
        changed = true;
      }
    }
    if (changed) this._saveCatalog();
    const remaining = this.getCoverCacheStats();
    return {
      clearedCount,
      freedBytes,
      remainingCount: remaining.count,
      remainingBytes: remaining.bytes
    };
  }

  getSummary() {
    let withNotes = 0, withDuration = 0, withCovers = 0, withHashes = 0;
    for (const e of this.entries) {
      if (e.notes && Object.keys(e.notes).length) withNotes++;
      if (e.durationSec) withDuration++;
      if (this.coverPath(e)) withCovers++;
      if (e.vhash || e.vhashCrop) withHashes++;
    }
    return {
      count: this.entries.length,
      withNotes,
      withDuration,
      withCovers,
      withHashes,
      coverCache: this.getCoverCacheStats(),
      syncing: this.syncing,
      lastSyncAt: this.lastSyncAt
    };
  }

  recordChartNotes(title, diff, totalNotes) {
    const n = Math.round(Number(totalNotes) || 0);
    if (!title || !diff || n < 50 || n > 4500) return;
    const key = normalizeTitleKey(title);
    if (!key) return;
    let entry = this.byKey.get(key);
    if (!entry) {
      entry = this._hydrateEntry({ title });
      this.byKey.set(key, entry);
      this.entries.push(entry);
    }
    entry.notes = entry.notes || {};
    if (entry.notes[diff] !== n) {
      entry.notes[diff] = n;
      this._saveCatalog();
    }
  }

  setVisualHash(titleOrId, vhash, isCrop = false) {
    if (!vhash || !vhash.dhash) return;
    const entry = this.byId.get(titleOrId) || this.byKey.get(normalizeTitleKey(titleOrId));
    if (!entry) return;
    if (isCrop) entry.vhashCrop = vhash;
    else entry.vhash = vhash;
    this._saveCatalog();
  }

  // Return list of cached cover files that don't yet have a visual fingerprint
  getCoversNeedingHash() {
    const list = [];
    for (const e of this.entries) {
      const full = this.coverPath(e);
      if (!full) continue;
      const isOfficial = e.coverSource !== 'crop' && !/_crop\./i.test(e.coverFile);
      if (isOfficial && !e.vhash) {
        list.push({ key: e.id || e.title, path: full, isOfficial: true });
      } else if (!isOfficial && !e.vhashCrop) {
        list.push({ key: e.id || e.title, path: full, isOfficial: false });
      }
    }
    return list;
  }

  syncOnlineCatalog() {
    this.syncTask ??= this.syncOnlineIndex().finally(() => { this.syncTask = null; });
    return this.syncTask;
  }

  // Sync full official Phigros catalog (350+ tracks with exact duration, BPM, difficulty constants & EZ/HD/IN/AT notes)
  // Primary: Catrong/phi-plugin (info.csv + infolist.json + notesInfo.json + spinfo.json + nicklist.yaml)
  // Supplement: 7aGiven/Phigros_Resource (@info/info.tsv + @info/difficulty.tsv)
  async syncOnlineIndex() {
    if (this.syncing) return this.getSummary();
    this.syncing = true;
    try {
      const phiPluginMirrors = (relPath) => [
        `https://cdn.jsdelivr.net/gh/Catrong/phi-plugin@main/${relPath}`,
        `https://fastly.jsdelivr.net/gh/Catrong/phi-plugin@main/${relPath}`,
        `https://gcore.jsdelivr.net/gh/Catrong/phi-plugin@main/${relPath}`,
        `https://ghfast.top/https://raw.githubusercontent.com/Catrong/phi-plugin/main/${relPath}`,
        `https://raw.githubusercontent.com/Catrong/phi-plugin/main/${relPath}`
      ];

      const phiResMirrors = (relPath) => [
        `https://cdn.jsdelivr.net/gh/7aGiven/Phigros_Resource@info/${relPath}`,
        `https://fastly.jsdelivr.net/gh/7aGiven/Phigros_Resource@info/${relPath}`,
        `https://gcore.jsdelivr.net/gh/7aGiven/Phigros_Resource@info/${relPath}`,
        `https://ghfast.top/https://raw.githubusercontent.com/7aGiven/Phigros_Resource/info/${relPath}`
      ];

      const [csvText, infolistText, notesInfoText, spinfoText, nickText, resTsvText, resDiffText] = await Promise.all([
        fetchFirstMirror(phiPluginMirrors('resources/info/info.csv'), 8000, false).catch(() => ''),
        fetchFirstMirror(phiPluginMirrors('resources/info/infolist.json'), 8000, false).catch(() => ''),
        fetchFirstMirror(phiPluginMirrors('resources/info/notesInfo.json'), 14000, false).catch(() => ''),
        fetchFirstMirror(phiPluginMirrors('resources/info/spinfo.json'), 7000, false).catch(() => ''),
        fetchFirstMirror(phiPluginMirrors('resources/info/nicklist.yaml'), 7000, false).catch(() => ''),
        fetchFirstMirror(phiResMirrors('info.tsv'), 6500, false).catch(() => ''),
        fetchFirstMirror(phiResMirrors('difficulty.tsv'), 6500, false).catch(() => '')
      ]);

      if (!csvText && !resTsvText) {
        throw new Error('无法拉取在线 Phigros 专用曲库（请检查网络）');
      }

      const infolist = (() => { try { return JSON.parse(infolistText); } catch (_) { return {}; } })();
      const notesInfo = (() => { try { return JSON.parse(notesInfoText); } catch (_) { return {}; } })();
      const spinfo = (() => { try { return JSON.parse(spinfoText); } catch (_) { return {}; } })();
      const nickMap = parseNicklistYaml(nickText);

      // Stage edits after the downloads so concurrent local observations are
      // included. Keep live entry identities for the reader and enrichment.
      const byKey = new Map();
      const byId = new Map();
      for (const [key, entry] of this.byKey) {
        const copy = { ...entry };
        byKey.set(key, copy);
        if (copy.id) byId.set(copy.id, copy);
      }
      let parsed = 0;
      const upsertSong = ({ id, title, composer, bpm, durationSec, notes, constants, levels, isSp }) => {
        const key = normalizeTitleKey(title);
        if (!key) return false;
        if (!isSp) parsed++;
        const existing = byKey.get(key) || (id && byId.get(id));
        const aliasList = nickMap.get(title) || nickMap.get(id) || [];

        if (existing) {
          if (id) existing.id = id;
          if (title && title.length >= existing.title.length) existing.title = title;
          if (composer) existing.composer = composer;
          if (bpm) existing.bpm = String(bpm);
          if (durationSec) existing.durationSec = durationSec;
          if (isSp) existing.isSp = true;
          if (notes) existing.notes = { ...(existing.notes || {}), ...notes };
          if (constants) existing.constants = { ...(existing.constants || {}), ...constants };
          if (levels) existing.levels = { ...(existing.levels || {}), ...levels };
          if (aliasList.length) {
            existing.aliases = Array.from(new Set([...(existing.aliases || []), ...aliasList]));
            existing._aliasKeys = existing.aliases
              .map((a) => normalizeTitleKey(a))
              .filter((k) => k.length >= 4 || extractCjkKey(k).length >= 3);
          }
          if (existing.id) byId.set(existing.id, existing);
          return false;
        }

        const ent = this._hydrateEntry({
          id: id || '',
          title,
          composer: composer || '',
          bpm: bpm ? String(bpm) : '',
          durationSec: durationSec || null,
          notes: notes || {},
          constants: constants || {},
          levels: levels || {},
          isSp: Boolean(isSp),
          aliases: aliasList
        });
        byKey.set(key, ent);
        if (ent.id) byId.set(ent.id, ent);
        return true;
      };

      let added = 0;

      // 1. Parse Catrong/phi-plugin info.csv + infolist.json + notesInfo.json (Authoritative!)
      if (csvText && csvText.includes('\t')) {
        const lines = csvText.split(/\r?\n/);
        for (let i = 1; i < lines.length; i++) {
          const line = lines[i].trim();
          if (!line) continue;
          const cols = line.split('\t');
          if (cols.length < 3) continue;
          const id = cols[0].trim();
          const title = cols[1].trim();
          const composer = (cols[2] || '').trim();
          if (!id || !title) continue;

          const constants = {};
          const levels = {};
          const diffCols = [['EZ', 8], ['HD', 9], ['IN', 10], ['AT', 11]];
          for (const [dName, idx] of diffCols) {
            const v = parseFloat(cols[idx]);
            if (Number.isFinite(v) && v > 0) {
              constants[dName] = v;
              levels[dName] = Math.floor(v);
            }
          }

          const meta = infolist[id] || {};
          let durationSec = parseDurationToSec(meta.length);
          const bpm = meta.bpm ? String(meta.bpm).trim() : '';

          const notes = {};
          const nObj = notesInfo[id];
          if (nObj && typeof nObj === 'object') {
            for (const dName of ['EZ', 'HD', 'IN', 'AT']) {
              const chart = nObj[dName];
              if (chart && Array.isArray(chart.t) && chart.t.length >= 4) {
                const tot = chart.t.reduce((acc, x) => acc + (Number(x) || 0), 0);
                if (tot >= 30 && tot <= 6000) notes[dName] = tot;
              }
              if (!durationSec && chart && Number(chart.m) >= 25 && Number(chart.m) <= 900) {
                durationSec = Math.round(Number(chart.m));
              }
            }
          }

          if (upsertSong({ id, title, composer, bpm, durationSec, notes, constants, levels, isSp: false })) {
            added++;
          }
        }
      }

      // 2. Parse Catrong/phi-plugin spinfo.json (19+ SP / April Fools tracks!)
      for (const id of Object.keys(spinfo)) {
        const sp = spinfo[id];
        if (!sp || !sp.song) continue;
        const durationSec = parseDurationToSec(sp.length);
        const notes = {};
        const levels = {};
        if (sp.chart && typeof sp.chart === 'object') {
          for (const chKey of Object.keys(sp.chart)) {
            const ch = sp.chart[chKey];
            const c = parseInt(ch && ch.combo, 10);
            if (c >= 30 && c <= 6000) notes.SP = c;
            const lv = parseInt(ch && ch.level, 10);
            if (lv >= 1 && lv <= 20) levels.SP = lv;
          }
        }
        if (upsertSong({
          id,
          title: sp.song,
          composer: sp.composer || '',
          bpm: sp.bpm || '',
          durationSec,
          notes,
          constants: {},
          levels,
          isSp: true
        })) {
          added++;
        }
      }

      // 3. Supplement with 7aGiven/Phigros_Resource info.tsv + difficulty.tsv for any extra/newer tracks
      const resDiffMap = new Map();
      if (resDiffText && resDiffText.includes('\t')) {
        for (const rawLine of resDiffText.split(/\r?\n/)) {
          const cols = rawLine.trim().split('\t');
          if (cols.length < 4) continue;
          const id = cols[0].trim();
          const cObj = {};
          const lObj = {};
          [['EZ', 1], ['HD', 2], ['IN', 3], ['AT', 4]].forEach(([dn, ci]) => {
            const v = parseFloat(cols[ci]);
            if (Number.isFinite(v) && v > 0) { cObj[dn] = v; lObj[dn] = Math.floor(v); }
          });
          resDiffMap.set(id, { constants: cObj, levels: lObj });
        }
      }

      if (resTsvText && resTsvText.includes('\t')) {
        for (const rawLine of resTsvText.split(/\r?\n/)) {
          const cols = rawLine.trim().split('\t');
          if (cols.length < 2) continue;
          const id = cols[0].trim();
          const title = cols[1].trim();
          const composer = (cols[2] || '').trim();
          if (!id || !title) continue;
          const dInfo = resDiffMap.get(id) || {};
          if (upsertSong({
            id,
            title,
            composer,
            constants: dInfo.constants,
            levels: dInfo.levels,
            isSp: false
          })) {
            added++;
          }
        }
      }

      if (!parsed) throw new Error('在线曲库格式无效');
      const syncedAt = Date.now();
      if (!this._saveCatalog(Array.from(byKey.values()), syncedAt)) {
        throw Object.assign(new Error('无法保存曲库'), { code: 'CATALOG_WRITE' });
      }
      for (const [key, entry] of this.byKey) byKey.set(key, Object.assign(entry, byKey.get(key)));
      this._rebuildIndex(byKey);
      this.lastSyncAt = syncedAt;
      return { ...this.getSummary(), added };
    } finally {
      this.syncing = false;
    }
  }

  // Score a single candidate OCR string against a single catalog entry
  _scoreTitleAgainstEntry(candKey, candCjk, candAscii, entry, context) {
    let base = 0;

    // 1. Exact full normalized key match
    if (candKey && candKey === entry._key) {
      base = 1.0;
    } else {
      // 2. Full Levenshtein similarity
      if (candKey.length >= 2 && entry._key.length >= 2) {
        const maxLen = Math.max(candKey.length, entry._key.length);
        const levSim = 1 - levenshtein(candKey, entry._key) / maxLen;
        if (levSim > base) base = levSim;
      }

      // 3. Partial Core Substring Containment (handles judgment-line occlusion & missing kana/symbols!)
      if (candKey.length >= 4 && entry._key.length >= 4) {
        if (entry._key.includes(candKey)) {
          const cov = candKey.length / entry._key.length;
          base = Math.max(base, 0.78 + Math.min(0.18, cov * 0.22));
        } else if (candKey.includes(entry._key) && entry._key.length >= 4) {
          const cov = entry._key.length / candKey.length;
          base = Math.max(base, 0.76 + Math.min(0.18, cov * 0.22));
        }
      }

      // 4. ASCII Core Substring Match (e.g. "Lyrith" -> "Lyrith -迷宮リリス-", "Wild Dances" -> "大和撫子 -Wild Dances-")
      if (candAscii.length >= 4 && entry._asciiKey.length >= 4) {
        if (candAscii === entry._asciiKey) {
          base = Math.max(base, 0.93);
        } else if (entry._asciiKey.includes(candAscii) || candAscii.includes(entry._asciiKey)) {
          const shortLen = Math.min(candAscii.length, entry._asciiKey.length);
          const longLen = Math.max(candAscii.length, entry._asciiKey.length);
          if (shortLen >= 4) {
            base = Math.max(base, 0.76 + (shortLen / longLen) * 0.16);
          }
        } else {
          const maxA = Math.max(candAscii.length, entry._asciiKey.length);
          const simA = 1 - levenshtein(candAscii, entry._asciiKey) / maxA;
          if (simA >= 0.80) base = Math.max(base, simA * 0.94);
        }
      }

      // 5. CJK Kanji-Core Ordered Subsequence Match (Traditional/Japanese OCR missing kana!)
      // e.g. "月咏仁鸣石" vs "月詠に鳴る" (cjkKey="月咏鸣"): LCS=3/3=100%!
      if (candCjk.length >= 2 && entry._cjkKey.length >= 2) {
        if (candCjk === entry._cjkKey) {
          base = Math.max(base, 0.94);
        } else {
          const lcs = lcsLength(candCjk, entry._cjkKey);
          const recallEntry = lcs / entry._cjkKey.length;
          const precCand = lcs / candCjk.length;
          if (lcs >= 2 && recallEntry >= 0.66 && precCand >= 0.45) {
            const f1 = (2 * recallEntry * precCand) / (recallEntry + precCand);
            base = Math.max(base, 0.72 + f1 * 0.22);
          }
        }
      }

      // 6. Official Alias Check
      if (entry._aliasKeys && entry._aliasKeys.length && candKey.length >= 3) {
        for (const ak of entry._aliasKeys) {
          if (candKey === ak) { base = Math.max(base, 0.92); break; }
          if (candKey.length >= 4 && ak.length >= 4) {
            const simAl = 1 - levenshtein(candKey, ak) / Math.max(candKey.length, ak.length);
            if (simAl >= 0.85) base = Math.max(base, simAl * 0.88);
          }
        }
      }
    }

    if (base < 0.35) return 0;

    // Apply gameplay context priors (Difficulty, Level, Self-Calibrated Notes N)
    let score = base;
    const diff = context && context.diff;
    const level = context && Number(context.level);
    const notes = context && Number(context.notes);

    if (diff) {
      const hasDiff = (entry.levels && entry.levels[diff] != null) || (entry.notes && entry.notes[diff] != null);
      if (entry.levels && Object.keys(entry.levels).length > 0 && !hasDiff) {
        score -= 0.12;
      } else if (level > 0 && entry.levels && entry.levels[diff] != null) {
        const dLv = Math.abs(entry.levels[diff] - level);
        if (dLv === 0) score += 0.08;
        else if (dLv === 1) score += 0.01;
        else score -= 0.09;
      }

      if (notes >= 50 && entry.notes && entry.notes[diff]) {
        const tol = Math.max(2, Number(context.noteTolerance) || 5);
        const dN = Math.abs(entry.notes[diff] - notes);
        if (dN <= 1) score += 0.26;
        else if (dN <= tol) score += 0.18;
        else if (dN > Math.max(15, tol * 3)) score -= 0.14;
      }
    }

    return Math.min(1.25, Math.max(0, score));
  }

  // Match raw OCR string(s) using T2S normalization, partial core substring, CJK core & gameplay priors
  matchSong(rawTitleOrList, context = {}) {
    const rawList = Array.isArray(rawTitleOrList) ? rawTitleOrList : [rawTitleOrList];
    const cleanList = rawList
      .map((s) => String(s || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim())
      .filter((s) => s.length >= 1);
    if (!cleanList.length) return null;

    const prepared = cleanList.map((raw) => ({
      raw,
      key: normalizeTitleKey(raw),
      cjk: extractCjkKey(raw),
      ascii: extractAsciiKey(raw)
    })).filter((c) => c.key.length >= 1 || c.cjk.length >= 1);

    if (!prepared.length) return null;

    // Fast exact lookup when no conflicting context
    for (const c of prepared) {
      if (c.key.length >= 2 && this.byKey.has(c.key)) {
        return { entry: this.byKey.get(c.key), matched: true, similarity: 1.0, method: 'exact' };
      }
    }

    let best = null;
    let bestScore = 0;
    let secondScore = 0;

    for (const s of this.entries) {
      if (!s._key) continue;
      let entryBest = 0;
      for (const c of prepared) {
        const sc = this._scoreTitleAgainstEntry(c.key, c.cjk, c.ascii, s, context);
        if (sc > entryBest) entryBest = sc;
      }
      if (entryBest > bestScore) {
        secondScore = bestScore;
        bestScore = entryBest;
        best = s;
      } else if (entryBest > secondScore) {
        secondScore = entryBest;
      }
    }

    const threshold = (context && context.diff && context.level) ? 0.68 : 0.72;
    if (best && bestScore >= threshold) {
      return {
        entry: best,
        matched: true,
        similarity: Math.min(1, bestScore),
        margin: bestScore - secondScore,
        method: bestScore >= 0.95 ? 'norm_exact' : 'fuzzy_core'
      };
    }

    const primaryClean = cleanList[0];
    if (primaryClean.length >= 2 && primaryClean.length <= 56) {
      return {
        entry: this._hydrateEntry({ title: primaryClean }),
        matched: false,
        similarity: bestScore,
        method: 'raw'
      };
    }
    return null;
  }

  // Joint Fingerprint Lookup: (Difficulty + Level + Exact/Self-Calibrated Total Notes N) + optional weak title hints!
  // Solves Japanese kana, Traditional Chinese & special-symbol titles even when OCR produces gibberish!
  matchByFingerprint({ diff, level, notes, tolerance = 3, titleCandidates = [] }) {
    const nVal = Math.round(Number(notes) || 0);
    if (!diff || nVal < 50) return null;

    const lvNum = Number(level) || 0;
    const tol = Math.max(0, Math.min(14, Number(tolerance)));
    const preparedTitles = (Array.isArray(titleCandidates) ? titleCandidates : [titleCandidates])
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .map((raw) => ({
        key: normalizeTitleKey(raw),
        cjk: extractCjkKey(raw),
        ascii: extractAsciiKey(raw)
      }));

    const hits = [];
    for (const s of this.entries) {
      const chartN = s.notes && s.notes[diff];
      if (!chartN) continue;
      const dN = Math.abs(chartN - nVal);
      if (dN > tol) continue;

      const chartLv = s.levels && s.levels[diff];
      let lvPenalty = 0;
      if (lvNum > 0 && chartLv != null) {
        const dLv = Math.abs(chartLv - lvNum);
        if (dLv > 1) continue;
        lvPenalty = dLv * 0.25;
      }

      let titleBonus = 0;
      for (const c of preparedTitles) {
        if (!c.key && !c.cjk) continue;
        const sc = this._scoreTitleAgainstEntry(c.key, c.cjk, c.ascii, s, {});
        if (sc > titleBonus) titleBonus = sc;
      }

      const noteScore = 1 - (dN / Math.max(1, tol + 1)) * 0.35;
      const totalScore = noteScore - lvPenalty + titleBonus * 0.55;
      hits.push({ entry: s, dN, chartLv, titleBonus, totalScore });
    }

    if (!hits.length) return null;
    hits.sort((a, b) => b.totalScore - a.totalScore || a.dN - b.dN);

    const top = hits[0];
    const second = hits[1] || null;
    const unique = hits.length === 1;
    const exactUnique = top.dN <= 1 && (!second || second.dN >= top.dN + 2);
    const clearWinner = unique || exactUnique || (second && (top.totalScore - second.totalScore) >= 0.22);

    if (!clearWinner) return null;
    return {
      entry: top.entry,
      unique,
      dN: top.dN,
      candidatesCount: hits.length,
      confidence: Math.min(0.99, 0.78 + (unique ? 0.16 : 0) + (top.dN === 0 ? 0.06 : 0) + top.titleBonus * 0.12),
      method: 'fingerprint_n'
    };
  }

  // Visual Jacket Fingerprint Matching (64-bit dHash + 4x4 RGB signature)
  matchByVisualHash(probeHash, context = {}) {
    if (!probeHash || !probeHash.dhash) return null;
    const diff = context.diff || '';
    const lvNum = Number(context.level) || 0;

    let best = null;
    let bestCombined = 999;
    let secondCombined = 999;
    let bestHam = 64;
    let bestRgb = 255;

    for (const s of this.entries) {
      const hashes = [s.vhash, s.vhashCrop].filter((h) => h && h.dhash);
      if (!hashes.length) continue;

      if (diff && lvNum > 0 && s.levels && s.levels[diff] != null && Math.abs(s.levels[diff] - lvNum) > 1) {
        continue;
      }

      for (const h of hashes) {
        const ham = hammingHex64(probeHash.dhash, h.dhash);
        const rgb = rgbGridDistance(probeHash.rgb, h.rgb);
        const combined = ham * 1.5 + rgb * 0.55;
        if (combined < bestCombined) {
          secondCombined = bestCombined;
          bestCombined = combined;
          best = s;
          bestHam = ham;
          bestRgb = rgb;
        } else if (combined < secondCombined) {
          secondCombined = combined;
        }
      }
    }

    const strong = (bestHam <= 14 && bestRgb <= 34) || (bestHam <= 18 && bestRgb <= 22) || (bestHam <= 10 && bestRgb <= 45);
    if (!best || !strong) return null;
    if (secondCombined < 999 && (secondCombined - bestCombined) < 5 && bestHam > 10) return null;

    return {
      entry: best,
      hamming: bestHam,
      rgbDist: Math.round(bestRgb * 10) / 10,
      confidence: Math.max(0.75, Math.min(0.99, 1 - (bestHam / 36) - (bestRgb / 180))),
      method: 'visual_hash'
    };
  }

  coverPath(entry) {
    const file = entry?.coverFile;
    if (!file || typeof file !== 'string' || !/^[^\\/:\x00-\x1f]+\.(png|jpe?g|webp)$/i.test(file)) return null;
    const full = path.join(this.coversDir, file);
    try { return fs.lstatSync(full).isFile() ? full : null; }
    catch { return null; }
  }

  getCoverUrl(entry) {
    if (!this.coverPath(entry)) return '';
    return `/runtime/covers/${encodeURIComponent(entry.coverFile)}`;
  }

  // Save in-game cropped jacket (Settlement Left / Song Select Right) as permanent offline fallback!
  // Never overwrites a verified official unpacked cover, but always stores crop vhash for offline matching!
  saveCroppedCover(titleOrEntry, image, vhash = null) {
    if (!titleOrEntry || !image) return '';
    let entry = typeof titleOrEntry === 'string'
      ? (this.byKey.get(normalizeTitleKey(titleOrEntry)) || this.matchSong(titleOrEntry)?.entry)
      : titleOrEntry;
    if (!entry || !entry.title) return '';

    const key = entry._key || normalizeTitleKey(entry.title);
    if (!this.byKey.has(key)) {
      entry = this._hydrateEntry(entry);
      this.byKey.set(key, entry);
      this.entries.push(entry);
    } else {
      entry = this.byKey.get(key);
    }

    let changed = false;
    if (vhash && vhash.dhash && !entry.vhashCrop) {
      entry.vhashCrop = vhash;
      changed = true;
    }

    // Preserve verified official unpacked jacket if already cached
    const hasOfficial = entry.coverSource === 'official' && Boolean(this.getCoverUrl(entry));
    if (hasOfficial) {
      if (changed) this._saveCatalog();
      return this.getCoverUrl(entry);
    }

    try {
      const buf = Buffer.isBuffer(image) ? image : Buffer.from(String(image).replace(/^data:image\/[^;]+;base64,/, ''), 'base64');
      if (buf.length < 1200) return this.getCoverUrl(entry);

      const slug = safeFileSlug(entry.id || entry.title);
      const fname = slug + (Buffer.isBuffer(image) ? '_crop.png' : '_crop.jpg');
      const out = path.join(this.coversDir, fname);
      const tmp = out + '.tmp';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, out);
      entry.coverFile = fname;
      entry.coverSource = 'crop';
      this._saveCatalog();
      return `/runtime/covers/${encodeURIComponent(fname)}`;
    } catch (_) {
      if (changed) this._saveCatalog();
      return this.getCoverUrl(entry);
    }
  }

  async _downloadCoverToCache(entry, imageUrls) {
    if (!imageUrls.length) return '';
    const slug = safeFileSlug(entry.id || entry.title);
    for (const url of imageUrls) {
      try {
        const { buf, contentType } = await fetchWithTimeout(url, 6500, true);
        if (!buf || buf.length < 2000) continue;
        // Verify valid image magic bytes (PNG / JPEG / WebP) so error HTML pages are never cached!
        const isPng = buf[0] === 0x89 && buf[1] === 0x50;
        const isJpg = buf[0] === 0xFF && buf[1] === 0xD8;
        const isWebp = buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
        if (!isPng && !isJpg && !isWebp) continue;

        const ext = isPng ? '.png' : (isWebp ? '.webp' : '.jpg');
        const fname = `${slug}${ext}`;
        const out = path.join(this.coversDir, fname);
        const tmp = out + '.tmp';
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, out);
        entry.coverFile = fname;
        entry.coverSource = 'official';
        return fname;
      } catch (_) {}
    }
    return '';
  }

  // Resolve Wiki template jacket field / page image list via MediaWiki `prop=imageinfo&iiprop=url` (NO pageimages!)
  async _fetchWikiCoverViaImageInfo(entry, parsedCoverTitle = '') {
    const wikis = [
      'https://phigros.fandom.com/api.php',
      'https://wiki.biligame.com/phigros/api.php'
    ];

    for (const apiBase of wikis) {
      try {
        let fileTitle = parsedCoverTitle;

        if (!fileTitle) {
          const listUrl = `${apiBase}?action=query&titles=${encodeURIComponent(entry.title)}&prop=images&imlimit=25&format=json&redirects=1`;
          const listJson = JSON.parse(await fetchWithTimeout(listUrl, 5000, false));
          const pages = listJson && listJson.query && listJson.query.pages;
          const page = pages ? Object.values(pages)[0] : null;
          const imgs = (page && Array.isArray(page.images)) ? page.images.map((x) => x.title) : [];
          const titleKey = normalizeTitleKey(entry.title);

          // Prefer exact jacket artwork file (exclude results, April Fools, videos, avatars, icons)
          const scored = imgs
            .filter((t) => /\.(png|webp|jpg|jpeg)$/i.test(t))
            .filter((t) => !/result|afd|cutscene|avatar|icon|badge|difficulty|logo/i.test(t))
            .map((t) => {
              const base = t.replace(/^(?:File|Image|文件):/i, '').replace(/\.(png|webp|jpg|jpeg)$/i, '');
              const bk = normalizeTitleKey(base);
              let score = 0;
              if (bk === titleKey) score = 100;
              else if (bk.includes(titleKey) || titleKey.includes(bk)) score = 70;
              else score = 20;
              if (/ill|cover|jacket|曲绘/i.test(base)) score += 15;
              return { title: t, score };
            })
            .sort((a, b) => b.score - a.score);

          if (scored.length && scored[0].score >= 60) {
            fileTitle = scored[0].title;
          }
        }

        if (!fileTitle) continue;
        if (!/^(?:File|Image|文件):/i.test(fileTitle)) fileTitle = `File:${fileTitle}`;

        const infoUrl = `${apiBase}?action=query&titles=${encodeURIComponent(fileTitle)}&prop=imageinfo&iiprop=url&format=json`;
        const infoJson = JSON.parse(await fetchWithTimeout(infoUrl, 5000, false));
        const infoPages = infoJson && infoJson.query && infoJson.query.pages;
        const infoPage = infoPages ? Object.values(infoPages)[0] : null;
        const imgUrl = infoPage && infoPage.imageinfo && infoPage.imageinfo[0] && infoPage.imageinfo[0].url;
        if (imgUrl) {
          const fname = await this._downloadCoverToCache(entry, [imgUrl]);
          if (fname) return fname;
        }
      } catch (_) {}
    }
    return '';
  }

  // Online enrichment: genuine Phigros unpacked covers (phi-plugin-ill -> Phigros_Resource -> Wiki imageinfo)
  // and genuine Phigros Wiki metadata ONLY (ZERO iTunes fallback!)
  async enrichSong(titleOrEntry) {
    let entry = typeof titleOrEntry === 'string'
      ? (this.matchSong(titleOrEntry)?.entry || null)
      : titleOrEntry;
    if (!entry || !entry.title) return null;

    const key = entry._key || normalizeTitleKey(entry.title);
    if (!this.byKey.has(key)) {
      entry = this._hydrateEntry(entry);
      this.byKey.set(key, entry);
      this.entries.push(entry);
    } else {
      entry = this.byKey.get(key);
    }

    const hasOfficialCover = entry.coverSource === 'official' && Boolean(this.getCoverUrl(entry));
    const hasMeta = Boolean(entry.durationSec && entry.notes && Object.keys(entry.notes).length > 0);
    if (hasOfficialCover && hasMeta) return entry;

    if (this.inflight.has(key)) return this.inflight.get(key);

    const task = (async () => {
      try {
        let wikiParsedCoverTitle = '';

        // 1. If missing duration/BPM/notes (e.g., brand-new song not yet in synced catalog), parse Phigros Wikis
        if (!hasMeta) {
          const wikiApis = [
            `https://phigros.fandom.com/api.php?action=parse&page=${encodeURIComponent(entry.title)}&prop=wikitext&format=json&redirects=1`,
            `https://wiki.biligame.com/phigros/api.php?action=parse&page=${encodeURIComponent(entry.title)}&prop=wikitext&format=json&redirects=1`
          ];
          for (const apiUrl of wikiApis) {
            try {
              const txt = await fetchWithTimeout(apiUrl, 5000, false);
              if (!txt || txt.trim().startsWith('<')) continue;
              const json = JSON.parse(txt);
              const wt = json && json.parse && json.parse.wikitext && json.parse.wikitext['*'];
              if (!wt) continue;
              const parsed = parseWikiMetadata(wt);
              if (parsed) {
                if (parsed.durationSec && !entry.durationSec) entry.durationSec = parsed.durationSec;
                if (parsed.bpm && !entry.bpm) entry.bpm = parsed.bpm;
                if (parsed.notes && Object.keys(parsed.notes).length) {
                  entry.notes = { ...(entry.notes || {}), ...parsed.notes };
                }
                if (parsed.coverFileTitle && !wikiParsedCoverTitle) {
                  wikiParsedCoverTitle = parsed.coverFileTitle;
                }
                if (entry.durationSec && Object.keys(entry.notes || {}).length) break;
              }
            } catch (_) {}
          }
        }

        // 2. Fetch Official Unpacked Jacket Cover Art (phi-plugin-ill -> Phigros_Resource -> Wiki imageinfo)
        if (!hasOfficialCover) {
          const coverCandidates = [];
          if (entry.id) {
            const cleanId = entry.id.replace(/\.0$/, '');
            const encId = encodeURIComponent(cleanId);
            if (entry.isSp) {
              coverCandidates.push(
                `https://cdn.jsdelivr.net/gh/Catrong/phi-plugin-ill@main/SP/${encId}.png`,
                `https://fastly.jsdelivr.net/gh/Catrong/phi-plugin-ill@main/SP/${encId}.png`,
                `https://ghfast.top/https://raw.githubusercontent.com/Catrong/phi-plugin-ill/main/SP/${encId}.png`
              );
            }
            // Primary: Catrong/phi-plugin-ill illLow/ & ill/
            coverCandidates.push(
              `https://cdn.jsdelivr.net/gh/Catrong/phi-plugin-ill@main/illLow/${encId}.png`,
              `https://fastly.jsdelivr.net/gh/Catrong/phi-plugin-ill@main/illLow/${encId}.png`,
              `https://gcore.jsdelivr.net/gh/Catrong/phi-plugin-ill@main/illLow/${encId}.png`,
              `https://ghfast.top/https://raw.githubusercontent.com/Catrong/phi-plugin-ill/main/illLow/${encId}.png`,
              `https://cdn.jsdelivr.net/gh/Catrong/phi-plugin-ill@main/ill/${encId}.png`,
              `https://fastly.jsdelivr.net/gh/Catrong/phi-plugin-ill@main/ill/${encId}.png`,
              // Secondary: 7aGiven/Phigros_Resource unpacked illustrations
              `https://cdn.jsdelivr.net/gh/7aGiven/Phigros_Resource@illustrationLowRes/${encId}.png`,
              `https://fastly.jsdelivr.net/gh/7aGiven/Phigros_Resource@illustrationLowRes/${encId}.png`,
              `https://ghfast.top/https://raw.githubusercontent.com/7aGiven/Phigros_Resource/illustrationLowRes/${encId}.png`,
              `https://cdn.jsdelivr.net/gh/7aGiven/Phigros_Resource@illustration/${encId}.png`
            );
          }

          const downloaded = await this._downloadCoverToCache(entry, coverCandidates);
          if (!downloaded) {
            await this._fetchWikiCoverViaImageInfo(entry, wikiParsedCoverTitle);
          }
        }

        entry.enriched = true;
        this._saveCatalog();
        return entry;
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, task);
    return task;
  }
}

module.exports = {
  PhigrosCatalog,
  normalizeTitleKey,
  foldUnicode,
  extractCjkKey,
  extractAsciiKey,
  hammingHex64,
  rgbGridDistance,
  parseWikiMetadata
};
