// Shared with the studio. Keep this module independent of Node and React.

export interface DetectedPromptRatio {
  ratio: string;
  supported: boolean;
}

export function reducedRatio(width: number, height: number): string {
  let a = width;
  let b = height;
  while (b) {
    [a, b] = [b, a % b];
  }
  return `${width / a}:${height / a}`;
}

const supported = new Set(['1:1', '9:16', '16:9', '3:4', '4:3', '2:3', '3:2', '4:5', '5:4']);
const explicit =
  /(?:--(?:ar|aspect(?:-ratio)?)|画面比例|画幅比例|画布比例|宽高比|长宽比|纵横比|比例|分辨率|aspect[ _-]*ratio|\bratio|resolution|canvas size|output size)[\s"'=:为是设定至按用约的()\[\]-]*$/i;
const scene =
  /(?:画布|画幅|画面|出图|成图|输出|构图|横版|竖版|横图|竖图|横屏|竖屏|横向|纵向|竖向|横幅|竖幅|canvas|landscape|portrait|vertical|horizontal|output)[\s"'=:为是设定至按用约的()\[\]-]*$/i;
const subject =
  /(?:相框|画框|边框|照片框|海报框|窗框|挂画|装饰画|印刷品|商品|产品|物体|主体|参考图|原图|屏幕|显示器|电视机|镜框|\bframe|framed print|monitor|object|reference image|product)[^,。;!\n]{0,14}$/i;
const output =
  /(?:海报|摄影|商品图|产品图|宣传图|成片|全图|整图|图片|照片|画面|画布|出图|画幅|构图|画作|设计图|输出|portrait|landscape|poster|photograph)[^,。;!\n]{0,8}$/i;
const dimensions = /(?<![\d.])(\d{1,5})\s*(?:px\s*)?([:：∶×x✕*比/])\s*(\d{1,5})(?!\d|\.\d)/gi;
const chinese: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 九: 9, 十六: 16 };

/** Prefer an explicit canvas instruction over dimensions of objects in the scene. */
export function detectPromptRatio(text: string): DetectedPromptRatio | undefined {
  const input = text
    .normalize('NFKC')
    .replace(
      /(十六|[一二三四五九])\s*比\s*(十六|[一二三四五九])/g,
      (_, a: string, b: string) => `${chinese[a]}比${chinese[b]}`
    );

  let best: DetectedPromptRatio | undefined;
  let bestScore = 0;

  for (const match of input.matchAll(dimensions)) {
    const [, w, sep, h] = match;
    const width = Number(w);
    const height = Number(h);
    if (!width || !height) continue;

    const matchIndex = match.index ?? 0;
    const before = input.slice(Math.max(0, matchIndex - 48), matchIndex);
    const after = input.slice(matchIndex + match[0].length, matchIndex + match[0].length + 32);

    const flag = /--(?:ar|aspect(?:-ratio)?)[\s=:]*$/i.test(before);
    const canvas =
      /(?:画面|画布|画幅|成图|出图|最终输出|整体构图|canvas|output)\s*(?:的|宽高|长宽|aspect[ _-]*)?(?:比例|比|尺寸|分辨率|ratio|size)?[\s"'=:为是设定至按用约的()\[\]-]*$/i.test(
        before
      );
    const named =
      explicit.test(before) || /^\s*(?:的\s*)?(?:画面比例|画幅|宽高比|比例|aspect ratio)/i.test(after);
    const layout =
      scene.test(before) ||
      /^\s*(?:的\s*)?(?:画布|画幅|画面|竖版|横版|横屏|竖屏|竖图|横图|构图|竖构图|横构图|portrait|landscape|vertical|horizontal)/i.test(
        after
      );

    if (/(?:不要|禁止|避免|而非|不要用|不是|instead of|avoid|not)\s*$/i.test(before)) continue;

    if (!flag && !canvas) {
      if (
        before.search(subject) > before.search(output) ||
        /^\s*(?:的\s*)?(?:相框|画框|边框|镜框|挂画|厘米|毫米|英寸|cm\b|mm\b|inches\b|picture frame)/i.test(after)
      ) {
        continue;
      }
      if (
        /(?:时间|时刻|钟表|闹钟|钟面|早上|凌晨|上午|中午|下午|晚上|傍晚|北京时间|比分|配比|光圈|\bat|\btime|clock|score)[\s:=为是指向]*$/i.test(
          before
        ) ||
        /^\s*(?:[ap]\.?m\b|分(?!辨率)|时|秒|:\d{2})/i.test(after)
      ) {
        continue;
      }
      if (!named && !layout && (sep === '/' || /^0/.test(w) || /^0/.test(h))) {
        continue;
      }
    }

    const ratio = reducedRatio(width, height);
    const known = supported.has(ratio);
    // Don't turn a time, a date or a quantity into an unsupported-size error.
    const explicitSize = named || layout || canvas || flag;
    const wideScreen = /^(21:9|9:21)$/.test(`${w}:${h}`);
    if (!known && !explicitSize && !wideScreen) continue;
    // Bare times like 12:15 also reduce to supported ratios. Only reduce
    // nonstandard small pairs when a canvas directive supplies the context.
    if (!explicitSize && known && width < 100 && height < 100 && !supported.has(`${w}:${h}`)) {
      continue;
    }

    const score = flag ? 6 : canvas ? 5 : named ? 4 : layout ? 3 : width >= 100 && height >= 100 ? 2 : 1;
    if (score > bestScore) {
      bestScore = score;
      best = { ratio: known ? ratio : `${width}:${height}`, supported: known };
    }
  }

  return best;
}
