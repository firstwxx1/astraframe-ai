export type FlowStoryboardSuggestedMode =
  | 'text_to_video'
  | 'frames_to_video'
  | 'ingredients_to_video'
  | 'create_image';

export interface FlowPromptIngredientInput {
  name: string;
  category: string;
  description?: string;
}

export interface EnhanceFlowPromptInput {
  prompt: string;
  mode: string;
  cameraMotion?: string | null;
  shotFraming?: string | null;
  aspectRatio?: string | null;
  ingredients?: FlowPromptIngredientInput[];
}

export interface EnhanceFlowPromptResult {
  enhancedPrompt: string;
  addedDirectives: string[];
  notes: string;
}

export interface BreakdownStoryboardInput {
  concept: string;
  shotCount: number;
  style?: string;
  aspectRatio?: string;
  ingredients?: FlowPromptIngredientInput[];
}

export interface FlowStoryboardShotItem {
  index: number;
  title: string;
  shotFraming: string;
  cameraMotion: string;
  durationSec: number;
  prompt: string;
  suggestedMode: FlowStoryboardSuggestedMode;
  ingredientNames: string[];
}

export interface BreakdownStoryboardResult {
  title: string;
  summary: string;
  shots: FlowStoryboardShotItem[];
}

interface BilingualPreset {
  zhLabel: string;
  zhDirective: string;
  enLabel: string;
  enDirective: string;
}

const CAMERA_MOTION_PRESETS: Record<string, BilingualPreset> = {
  static_locked: {
    zhLabel: '固定三脚架',
    zhDirective: '固定三脚架稳定机位，画面沉稳克制，让主体微表情与环境光影流动自然发生',
    enLabel: 'Static Tripod',
    enDirective: 'locked-off static tripod camera with rock-steady framing letting natural motion and lighting breathe',
  },
  static: {
    zhLabel: '固定机位',
    zhDirective: '固定三脚架稳定机位，画面沉稳克制，让主体微表情与环境光影流动自然发生',
    enLabel: 'Static Tripod',
    enDirective: 'locked-off static tripod camera with rock-steady framing letting natural motion and lighting breathe',
  },
  dolly_in: {
    zhLabel: '缓慢推镜',
    zhDirective: '电影轨道缓慢平稳前推（Slow Dolly In），逐步压缩空间并聚焦核心主体情绪与细节',
    enLabel: 'Slow Dolly In',
    enDirective: 'smooth slow dolly-in camera movement gradually tightening focus onto the core subject and micro-details',
  },
  dolly_out: {
    zhLabel: '缓拉揭示',
    zhDirective: '电影轨道平稳后拉（Dolly Out），由局部细节缓缓延展揭示宏大环境全貌',
    enLabel: 'Dolly Out Reveal',
    enDirective: 'graceful dolly-out reveal smoothly pulling back to unveil the broader environment and spatial scale',
  },
  pan_left: {
    zhLabel: '向左摇镜',
    zhDirective: '云台匀速平稳向左水平摇镜（Pan Left），连贯扫视空间纵深与场景层次',
    enLabel: 'Smooth Pan Left',
    enDirective: 'controlled horizontal pan left across the scene with cinematic parallax and clean visual flow',
  },
  pan_right: {
    zhLabel: '向右摇镜',
    zhDirective: '云台匀速平稳向右水平摇镜（Pan Right），自然引导观众视线推进叙事',
    enLabel: 'Smooth Pan Right',
    enDirective: 'controlled horizontal pan right gliding smoothly across the frame to guide narrative attention',
  },
  tilt_up: {
    zhLabel: '向上仰摇',
    zhDirective: '镜头自下而上缓慢仰摇（Tilt Up），递进展现主体挺拔轮廓与空间纵深张力',
    enLabel: 'Tilt Up',
    enDirective: 'steady upward tilt camera move gradually revealing vertical scale and heroic silhouette',
  },
  tilt_down: {
    zhLabel: '向下俯摇',
    zhDirective: '镜头自上而下流畅俯摇（Tilt Down），由环境天际线自然过渡落点至核心主体',
    enLabel: 'Tilt Down',
    enDirective: 'fluid downward tilt transitioning from ambient skyline down to the focal subject',
  },
  orbit_left: {
    zhLabel: '左向环绕',
    zhDirective: '稳定器环绕主体向左做电影级弧线绕拍（Orbit Left），呈现立体光影反射与三维质感',
    enLabel: 'Orbit Left',
    enDirective: 'cinematic arc orbit moving smoothly counter-clockwise around the subject to showcase 3D form and specular highlights',
  },
  orbit_right: {
    zhLabel: '右向环绕',
    zhDirective: '稳定器环绕主体向右做电影级弧线绕拍（Orbit Right），凸显雕塑感轮廓与前景虚化视差',
    enLabel: 'Orbit Right',
    enDirective: 'cinematic arc orbit moving smoothly clockwise around the subject with rich foreground bokeh parallax',
  },
  crane_up: {
    zhLabel: '摇臂升镜',
    zhDirective: '电影摇臂丝滑拉升（Crane Up），视野随高度舒展营造史诗级开阔空间感',
    enLabel: 'Crane Up',
    enDirective: 'sweeping crane-up elevation rising effortlessly to establish sweeping cinematic scale',
  },
  crane_down: {
    zhLabel: '摇臂降落',
    zhDirective: '电影摇臂由高处缓降切入现场（Crane Down），沉浸式拉近观众与主体距离',
    enLabel: 'Crane Down',
    enDirective: 'smooth crane-down descent gliding from above directly into the intimate heart of the scene',
  },
  tracking_follow: {
    zhLabel: '电影跟拍',
    zhDirective: '斯坦尼康同步侧向跟拍（Tracking Follow），与主体速度严密贴合，背景呈现电影级丝滑运动视差',
    enLabel: 'Tracking Follow',
    enDirective: 'fluid Steadicam tracking shot moving in sync with the subject with cinematic parallax motion',
  },
  tracking: {
    zhLabel: '电影跟拍',
    zhDirective: '斯坦尼康同步侧向跟拍（Tracking Shot），与主体速度严密贴合，背景呈现电影级丝滑运动视差',
    enLabel: 'Steadicam Tracking',
    enDirective: 'fluid Steadicam tracking shot moving in sync with the subject with cinematic parallax motion',
  },
  handheld_cinema: {
    zhLabel: '手持纪实',
    zhDirective: '克制的微幅呼吸感电影手持运镜（Handheld Cinema），强化真实临场氛围与情绪张力',
    enLabel: 'Handheld Cinema',
    enDirective: 'subtle organic cinema handheld movement adding visceral presence and intimate documentary realism',
  },
  handheld: {
    zhLabel: '手持纪实',
    zhDirective: '克制的微幅呼吸感电影手持运镜（Subtle Handheld），强化真实临场氛围与情绪张力',
    enLabel: 'Cinematic Handheld',
    enDirective: 'subtle organic cinema handheld movement adding visceral presence and intimate documentary realism',
  },
  zoom_in: {
    zhLabel: '光学推进',
    zhDirective: '长焦镜头平稳光学推进（Optical Zoom In），细腻压缩背景空间并突出戏剧焦点',
    enLabel: 'Optical Zoom In',
    enDirective: 'smooth optical telephoto zoom-in compressing background depth onto the dramatic focal point',
  },
  zoom_out: {
    zhLabel: '光学拉远',
    zhDirective: '镜头平稳光学拉远（Optical Zoom Out），缓缓释放视野并留出情绪余韵',
    enLabel: 'Optical Zoom Out',
    enDirective: 'controlled optical zoom-out expanding context and leaving quiet atmospheric resonance',
  },
  fpv: {
    zhLabel: '穿梭运镜',
    zhDirective: '流畅高速低空穿梭镜头（FPV Fly-through），丝滑穿过空间前景带来强烈沉浸冲击力',
    enLabel: 'FPV Fly-Through',
    enDirective: 'sleek agile FPV fly-through gliding cleanly past foreground elements with crisp motion clarity',
  },
};

const SHOT_FRAMING_PRESETS: Record<string, BilingualPreset> = {
  extreme_wide: {
    zhLabel: '大远景',
    zhDirective: '宏大大远景构图（Extreme Wide Shot），强调天地尺度、空气透视与建筑/自然环境氛围',
    enLabel: 'Extreme Wide Shot',
    enDirective: 'expansive extreme wide establishing shot emphasizing environmental scale and atmospheric perspective',
  },
  wide_shot: {
    zhLabel: '全景构图',
    zhDirective: '开阔电影全景构图（Wide Establishing Shot），交代完整场景空间关系与环境动线',
    enLabel: 'Wide Shot',
    enDirective: 'balanced wide establishing composition clearly framing the subject within the full spatial environment',
  },
  wide: {
    zhLabel: '全景构图',
    zhDirective: '开阔电影全景构图（Wide Establishing Shot），交代完整场景空间关系与环境动线',
    enLabel: 'Wide Shot',
    enDirective: 'balanced wide establishing composition clearly framing the subject within the full spatial environment',
  },
  medium_wide: {
    zhLabel: '中全景',
    zhDirective: '经典中全景构图（Medium Wide Shot），兼顾主体完整姿态与周围环境叙事元素',
    enLabel: 'Medium Wide Shot',
    enDirective: 'classic medium-wide framing balancing full subject posture with contextual storytelling cues',
  },
  medium_shot: {
    zhLabel: '中景叙事',
    zhDirective: '标准电影中景构图（Medium Shot），遵循三分法黄金分割，平衡主体动作与视觉层次',
    enLabel: 'Medium Shot',
    enDirective: 'classic medium shot following rule-of-thirds composition balancing action, posture, and foreground depth',
  },
  medium: {
    zhLabel: '中景叙事',
    zhDirective: '标准电影中景构图（Medium Shot），遵循三分法黄金分割，平衡主体动作与视觉层次',
    enLabel: 'Medium Shot',
    enDirective: 'classic medium shot following rule-of-thirds composition balancing action, posture, and foreground depth',
  },
  medium_close_up: {
    zhLabel: '中近景',
    zhDirective: '精致中近景构图（Medium Close-Up），细腻捕捉主体情绪神态与服饰材质层次',
    enLabel: 'Medium Close-Up',
    enDirective: 'intimate medium close-up capturing nuanced expression, wardrobe texture, and directional key light',
  },
  medium_close: {
    zhLabel: '中近景',
    zhDirective: '精致中近景构图（Medium Close-Up），细腻捕捉主体情绪神态与服饰材质层次',
    enLabel: 'Medium Close-Up',
    enDirective: 'intimate medium close-up capturing nuanced expression, wardrobe texture, and directional key light',
  },
  close_up: {
    zhLabel: '细节特写',
    zhDirective: '高张力特写构图（Close-Up），浅景深柔化背景，精准呈现微表情、材质肌理与高光反射',
    enLabel: 'Close-Up',
    enDirective: 'expressive close-up with creamy shallow depth of field spotlighting fine texture and micro-expressions',
  },
  macro_detail: {
    zhLabel: '商业微距',
    zhDirective: '100mm 电影商业微距极特写（Macro Detail），放大呈现表面纹理、光斑折射与丝毫细节',
    enLabel: 'Macro Detail',
    enDirective: 'ultra-crisp commercial macro close-up magnifying micro-textures, light refraction, and intricate craftsmanship',
  },
  extreme_close_up: {
    zhLabel: '商业微距',
    zhDirective: '电影微距极特写（Extreme Close-Up Macro），放大呈现表面纹理、光斑折射与丝毫细节',
    enLabel: 'Extreme Close-Up',
    enDirective: 'tactile extreme macro close-up magnifying micro-textures, light refraction, and intricate craftsmanship',
  },
  over_shoulder: {
    zhLabel: '过肩视角',
    zhDirective: '电影感过肩构图（Over-the-Shoulder Shot），借柔和前景虚化建立叙事带入感与空间对话关系',
    enLabel: 'Over-the-Shoulder',
    enDirective: 'cinematic over-the-shoulder framing with soft foreground occlusion creating narrative immersion',
  },
  low_angle: {
    zhLabel: '低机位仰拍',
    zhDirective: '低机位仰拍构图（Low-Angle Shot），赋予主体雕塑般的戏剧张力与视觉崇高感',
    enLabel: 'Low-Angle Shot',
    enDirective: 'dramatic low-angle composition lending monumental presence and sculptural silhouette to the subject',
  },
  birds_eye: {
    zhLabel: '俯拍上帝视角',
    zhDirective: '高空垂直俯拍构图（Bird’s-Eye Overhead），突出几何秩序、光影线条与空间构成美学',
    enLabel: 'Bird’s-Eye Overhead',
    enDirective: 'crisp overhead bird’s-eye composition emphasizing geometric symmetry and graphic lighting patterns',
  },
};

const ASPECT_RATIO_DIRECTIVES: Record<string, { zh: string; en: string }> = {
  '16:9': {
    zh: '16:9 宽银幕电影画幅构图，左右留白富有呼吸感',
    en: '16:9 widescreen theatrical aspect ratio with balanced horizontal cinema framing',
  },
  '9:16': {
    zh: '9:16 竖屏电影级构图，强化纵向空间纵深与主体居中视觉锚点',
    en: '9:16 vertical cinema framing with strong vertical depth hierarchy and clean central subject anchor',
  },
  '1:1': {
    zh: '1:1 居中对称美学画幅，视觉焦点凝练均衡',
    en: '1:1 square editorial composition with symmetrical visual balance',
  },
  '4:3': {
    zh: '4:3 经典学院派胶片画幅构图，富有复古人文电影质感',
    en: '4:3 classic academy film aspect ratio with timeless cinema balance',
  },
  '3:4': {
    zh: '3:4 高端杂志画报竖构图，兼顾立体纵深与留白高级感',
    en: '3:4 editorial portrait composition with refined gallery framing',
  },
};

const CATEGORY_LABELS: Record<string, { zh: string; en: string }> = {
  character: { zh: '角色', en: 'character' },
  object: { zh: '核心道具/产品', en: 'hero object/product' },
  style: { zh: '视觉风格', en: 'visual style' },
  location: { zh: '场景空间', en: 'location' },
  frame: { zh: '参考关键帧', en: 'keyframe' },
  extracted_frame: { zh: '延续尾帧', en: 'continuation frame' },
  ingredient: { zh: '参考素材', en: 'reference asset' },
};

const STYLE_PROFILES: Record<
  string,
  { zhName: string; zhVisual: string; enVisual: string; defaultFpsHint: string }
> = {
  cinematic: {
    zhName: '电影质感',
    zhVisual: 'ARRI Alexa 电影机质感，变形宽银幕镜头、克制冷暖电影调色、自然体积光与细腻胶片颗粒',
    enVisual: 'shot on ARRI Alexa with anamorphic cinema glass, subtle film grain, volumetric lighting, balanced color grading',
    defaultFpsHint: '24fps',
  },
  commercial: {
    zhName: '商业广告',
    zhVisual: '高端商业 TCV 广告级布光，精准高光轮廓与纯净材质反射，节奏干脆高级、细节纤毫毕现',
    enVisual: 'luxury commercial campaign lighting, crisp specular highlights, pristine material finish, high-end studio polish',
    defaultFpsHint: '30fps',
  },
  minimal: {
    zhName: '极简美学',
    zhVisual: '极光浅白极简建筑光影，干净通透的漫射自然光、柔和阴影过渡、克制低饱和高级灰调',
    enVisual: 'minimalist architectural daylight, soft diffused shadows, refined clean palette, calm editorial elegance',
    defaultFpsHint: '24fps',
  },
  documentary: {
    zhName: '纪实人文',
    zhVisual: '自然光人文纪实风格，真实皮肤与环境肌理、不经雕琢的生活气息与细腻空气感',
    enVisual: 'authentic natural-light documentary cinematography, tactile real-world textures, candid human atmosphere',
    defaultFpsHint: '24fps',
  },
  animation: {
    zhName: '动画概念',
    zhVisual: '高精度电影级三维概念美术与柔和全局光渲染，笔触细腻、色彩通透梦幻且光影层次丰富',
    enVisual: 'feature-film 3D stylized concept art, luminous global illumination, painterly atmospheric depth',
    defaultFpsHint: '24fps',
  },
};

function isChineseDominant(text: string): boolean {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (text.match(/[a-zA-Z]/g) || []).length;
  return cjk >= 2 || cjk > latin * 0.25;
}

function normalizeStyleKey(rawStyle?: string): string {
  const s = (rawStyle || '').trim().toLowerCase();
  if (!s) return 'cinematic';
  if (s.includes('商业') || s.includes('广告') || s.includes('commercial') || s.includes('product')) {
    return 'commercial';
  }
  if (s.includes('极简') || s.includes('简约') || s.includes('minimal') || s.includes('editorial')) {
    return 'minimal';
  }
  if (s.includes('纪实') || s.includes('人文') || s.includes('doc')) {
    return 'documentary';
  }
  if (s.includes('动画') || s.includes('概念') || s.includes('anime') || s.includes('anim') || s.includes('3d')) {
    return 'animation';
  }
  return 'cinematic';
}

function inferSceneLighting(prompt: string, zh: boolean): string {
  const lower = prompt.toLowerCase();
  if (/霓虹|赛博|夜|雨夜|街头|酒吧|cyber|neon|night|rain/.test(lower)) {
    return zh
      ? '霓虹冷暖撞色边缘光与湿润路面镜面反光，暗部保留通透层次与轻薄雾气光晕'
      : 'moody neon edge lighting with wet reflective highlights, crisp shadow separation, and subtle atmospheric haze';
  }
  if (/产品|手表|香水|手机|耳机|茶|咖啡|瓶|商业|包装|product|watch|perfume|bottle|studio/.test(lower)) {
    return zh
      ? '棚拍级柔光箱主光叠加精准轮廓高光，主体材质折射纯净、暗部过渡丝滑高级'
      : 'precision commercial softbox key light with sculpted rim highlights and ultra-clean material reflections';
  }
  if (/森林|山|海|草原|日出|日落|黄昏|海边|雪|自然|forest|ocean|mountain|sunset|golden|beach|snow/.test(lower)) {
    return zh
      ? '黄金时段自然斜射体积光穿透空气微尘，远景柔和空气透视与真实自然光比'
      : 'natural golden-hour volumetric sunlight cutting gently through atmospheric mist with organic contrast';
  }
  return zh
    ? '电影级三点自然光影布局，主光雕塑立体轮廓、辅光细腻润泽暗部，伴随通透体积光层次'
    : 'cinematic three-point natural lighting sculpting dimensionality with luminous rim separation and soft shadow roll-off';
}

export function enhanceFlowPrompt(input: EnhanceFlowPromptInput): EnhanceFlowPromptResult {
  const rawPrompt = (input.prompt || '').trim().replace(/\s+/g, ' ');
  const zh = isChineseDominant(rawPrompt);
  const mode = (input.mode || 'text_to_video').trim().toLowerCase();
  const isImageMode = mode === 'create_image';

  const addedDirectives: string[] = [];
  const clauses: string[] = [];

  // 1. 景别构图
  const framingKey = (input.shotFraming || '').trim().toLowerCase();
  if (framingKey) {
    const preset = SHOT_FRAMING_PRESETS[framingKey];
    const framingText = preset ? (zh ? preset.zhDirective : preset.enDirective) : framingKey;
    if (!rawPrompt.toLowerCase().includes(framingKey) && !rawPrompt.includes(preset?.zhLabel ?? '__none__')) {
      clauses.push(framingText);
      addedDirectives.push(zh ? `景别构图：${preset?.zhLabel ?? framingKey}` : `Framing: ${preset?.enLabel ?? framingKey}`);
    }
  }

  // 2. 运镜控制（图像模式下仅作视角构图提示，视频模式完整写入运镜指令）
  const motionKey = (input.cameraMotion || '').trim().toLowerCase();
  if (motionKey && motionKey !== 'none') {
    const preset = CAMERA_MOTION_PRESETS[motionKey];
    if (!isImageMode) {
      const motionText = preset ? (zh ? preset.zhDirective : preset.enDirective) : motionKey;
      if (!rawPrompt.toLowerCase().includes(motionKey) && !rawPrompt.includes(preset?.zhLabel ?? '__none__')) {
        clauses.push(motionText);
        addedDirectives.push(zh ? `电影运镜：${preset?.zhLabel ?? motionKey}` : `Camera: ${preset?.enLabel ?? motionKey}`);
      }
    } else if (preset) {
      addedDirectives.push(zh ? `构图张力参考：${preset.zhLabel}` : `Dynamic angle ref: ${preset.enLabel}`);
    }
  }

  // 3. @素材一致性锚点融合
  const ingredients = Array.isArray(input.ingredients) ? input.ingredients.filter((i) => i && i.name?.trim()) : [];
  if (ingredients.length > 0) {
    const ingDescriptions: string[] = [];
    for (const ing of ingredients.slice(0, 5)) {
      const cleanName = ing.name.trim().replace(/^@+/, '');
      const cat = CATEGORY_LABELS[ing.category] ?? CATEGORY_LABELS.ingredient;
      const desc = (ing.description || '').trim();
      if (zh) {
        ingDescriptions.push(
          desc ? `@${cleanName}（${cat.zh}：${desc}）` : `@${cleanName}（${cat.zh}）`
        );
      } else {
        ingDescriptions.push(
          desc ? `@${cleanName} (${cat.en}: ${desc})` : `@${cleanName} (${cat.en})`
        );
      }
      addedDirectives.push(zh ? `素材锚点：@${cleanName}` : `Asset lock: @${cleanName}`);
    }
    clauses.push(
      zh
        ? `严格保持绑定参考素材的外观特征、服饰材质与色彩调性高度一致：${ingDescriptions.join('、')}`
        : `strictly maintain visual identity, wardrobe texture, and color continuity for bound references: ${ingDescriptions.join(', ')}`
    );
  }

  // 4. 光影氛围（检测原提示词是否已包含光影词，避免重复堆砌）
  const hasLighting = /光影|逆光|体积光|棚拍|自然光|黄昏|霓虹|柔和光|lighting|backlit|volumetric|golden hour|neon|chiaroscuro/i.test(
    rawPrompt
  );
  if (!hasLighting) {
    clauses.push(inferSceneLighting(rawPrompt, zh));
    addedDirectives.push(zh ? '光影氛围设计' : 'Cinematic lighting');
  }

  // 5. 镜头焦段与景深
  const hasOptics = /景深|虚化|焦段|35mm|50mm|85mm|微距|镜头|bokeh|depth of field|anamorphic|lens/i.test(
    rawPrompt
  );
  if (!hasOptics) {
    clauses.push(
      zh
        ? '采用 35mm 电影定焦镜头拍摄，自然浅景深营造柔和前景与背景焦外虚化，主体锐利清晰'
        : 'captured on 35mm prime cinema lens with organic shallow depth of field, tactile foreground separation, and crisp focal plane'
    );
    addedDirectives.push(zh ? '电影镜头与景深' : '35mm optics & depth of field');
  }

  // 6. 画幅构图提示
  const ratio = (input.aspectRatio || '').trim();
  if (ratio && ASPECT_RATIO_DIRECTIVES[ratio] && !rawPrompt.includes(ratio)) {
    clauses.push(zh ? ASPECT_RATIO_DIRECTIVES[ratio].zh : ASPECT_RATIO_DIRECTIVES[ratio].en);
    addedDirectives.push(zh ? `画幅构图：${ratio}` : `Aspect framing: ${ratio}`);
  }

  // 7. 质感与动态节奏（按 Flow 模式定制）
  const hasTexture = /质感|纹理|胶片|4k|8k|写实|细节|photorealistic|film grain|texture|ultra-detailed/i.test(
    rawPrompt
  );
  if (!hasTexture) {
    if (isImageMode) {
      clauses.push(
        zh
          ? '超写实材质纹理细节，高动态范围通透影调与极细微胶片质感，商业成片级精修水准'
          : 'photorealistic tactile material fidelity, refined high dynamic range tone mapping, subtle 35mm film grain, gallery-grade polish'
      );
      addedDirectives.push(zh ? '材质质感与精修影调' : 'Material fidelity & HDR tone');
    } else if (mode === 'frames_to_video') {
      clauses.push(
        zh
          ? '首尾关键帧之间运动轨迹丝滑连贯，光影与主体姿态遵循真实物理惯性自然演变，画面稳定无闪烁畸变'
          : 'seamless physical interpolation between start and end frames with coherent lighting evolution and zero temporal flicker'
      );
      addedDirectives.push(zh ? '首尾帧连贯物理过渡' : 'Seamless frame-to-frame transition');
    } else if (mode === 'extend') {
      clauses.push(
        zh
          ? '无缝承接上一镜尾帧的空间构图、光线方向与运动惯性，节奏自然延展推进，材质与色温始终如一'
          : 'seamlessly continuing the previous shot’s exact lighting direction, momentum, and color temperature with fluid pacing'
      );
      addedDirectives.push(zh ? '尾帧无缝续写延展' : 'Seamless tail-frame extension');
    } else if (mode === 'jump_to') {
      clauses.push(
        zh
          ? '干脆利落切入全新电影机位与叙事动作，同时严格锁死角色外貌、道具纹理与整体色彩基调一致'
          : 'crisp editorial cut into a fresh camera angle and story beat while preserving strict subject and palette continuity'
      );
      addedDirectives.push(zh ? '跳切新机位一致性锁定' : 'Jump-cut continuity lock');
    } else {
      clauses.push(
        zh
          ? '画面质感真实细腻、微粒通透，主体动作节奏克制流畅且遵循真实物理规律，无闪烁无畸变'
          : 'tactile photorealistic textures with subtle film grain, fluid natural pacing, physically coherent motion, zero artifacts'
      );
      addedDirectives.push(zh ? '电影质感与动态节奏' : 'Film texture & motion pacing');
    }
  }

  const separator = zh ? '；' : ', ';
  const punctuationEnd = zh ? '。' : '.';
  const trimmedBase = rawPrompt.replace(/[。；，,;]+$/, '');
  const enhancedPrompt = (
    clauses.length > 0 ? `${trimmedBase}${zh ? '。' : '. '}${clauses.join(separator)}${punctuationEnd}` : rawPrompt
  ).slice(0, 32000);

  const notes = zh
    ? `已完整保留原始核心创意，并补充了 ${addedDirectives.length} 项电影级导演指令（涵盖光影、景深、构图、材质质感${isImageMode ? '与影调' : '与运镜节奏'}）。`
    : `Preserved your core creative intent and layered ${addedDirectives.length} cinematic director directives covering lighting, optics, framing, and tactile pacing.`;

  return {
    enhancedPrompt,
    addedDirectives,
    notes,
  };
}

interface BeatTemplate {
  zhTitle: string;
  enTitle: string;
  phase: 'establish' | 'introduce' | 'detail' | 'develop' | 'climax' | 'resolve';
  shotFraming: string;
  cameraMotion: string;
  durationSec: number;
  zhActionHint: string;
  enActionHint: string;
}

const MASTER_BEAT_POOL: BeatTemplate[] = [
  {
    zhTitle: '开场建立 · 空间氛围',
    enTitle: 'Opening Establish · World Mood',
    phase: 'establish',
    shotFraming: 'extreme_wide',
    cameraMotion: 'crane_up',
    durationSec: 5,
    zhActionHint: '由宏大场景空间缓缓切入，奠定全片光线色调、环境空气感与故事基调',
    enActionHint: 'sweeping establishing view rising smoothly across the environment to set tone and spatial scale',
  },
  {
    zhTitle: '主体入画 · 情绪起势',
    enTitle: 'Subject Entrance · First Beat',
    phase: 'introduce',
    shotFraming: 'medium_shot',
    cameraMotion: 'tracking_follow',
    durationSec: 5,
    zhActionHint: '核心主体自然进入画面焦点，展现鲜明轮廓与克制动作节奏，开启叙事推进',
    enActionHint: 'core subject enters cleanly into focus with fluid tracking motion launching the narrative',
  },
  {
    zhTitle: '微距特写 · 质感工艺',
    enTitle: 'Tactile Detail · Craft Close-Up',
    phase: 'detail',
    shotFraming: 'close_up',
    cameraMotion: 'dolly_in',
    durationSec: 4,
    zhActionHint: '镜头细腻推近捕捉表面肌理、光影流转与关键微细节，放大触感与真实高级度',
    enActionHint: 'slow intimate dolly-in highlighting surface texture, subtle reflections, and delicate micro-details',
  },
  {
    zhTitle: '视角转换 · 互动展开',
    enTitle: 'Perspective Shift · Action Flow',
    phase: 'develop',
    shotFraming: 'medium_shot',
    cameraMotion: 'pan_right',
    durationSec: 5,
    zhActionHint: '切换沉浸视角展现主体与环境之间的交互动作，层层递进强化临场代入感',
    enActionHint: 'immersive perspective shift showcasing dynamic interaction between subject and environment',
  },
  {
    zhTitle: '环绕凝视 · 情绪蓄势',
    enTitle: 'Orbital Build · Rising Tension',
    phase: 'develop',
    shotFraming: 'medium_close_up',
    cameraMotion: 'orbit_left',
    durationSec: 5,
    zhActionHint: '电影弧线环绕拍摄凸显立体光影变化，节奏略微提速为高潮积蓄视觉能量',
    enActionHint: 'cinematic arc orbit building momentum and sculpting dimensional light toward the climax',
  },
  {
    zhTitle: '微距瞬间 · 节奏顿挫',
    enTitle: 'Micro Accent · Kinetic Beat',
    phase: 'detail',
    shotFraming: 'macro_detail',
    cameraMotion: 'static_locked',
    durationSec: 4,
    zhActionHint: '极近距离定格标志性触发动作，清脆视觉顿点承接情绪爆发',
    enActionHint: 'crisp macro visual accent freezing an iconic trigger detail right before peak motion',
  },
  {
    zhTitle: '视觉高潮 · 高光定势',
    enTitle: 'Visual Climax · Hero Moment',
    phase: 'climax',
    shotFraming: 'medium_close_up',
    cameraMotion: 'orbit_right',
    durationSec: 6,
    zhActionHint: '环绕运镜叠加饱满体积光与戏剧张力，将全片视觉高光与核心卖点推向巅峰',
    enActionHint: 'heroic orbital sweep bathed in volumetric light delivering the emotional and visual peak',
  },
  {
    zhTitle: '全景回望 · 余韵释放',
    enTitle: 'Aerial Release · Breathing Room',
    phase: 'climax',
    shotFraming: 'wide_shot',
    cameraMotion: 'tilt_up',
    durationSec: 5,
    zhActionHint: '视野顺势仰摇展开全局动势，在高光之后留出优雅呼吸感与电影史诗感',
    enActionHint: 'elevated release tilting upward to breathe after the visual climax with grand composure',
  },
  {
    zhTitle: '柔和过渡 · 细节回味',
    enTitle: 'Gentle Transition · Warm Echo',
    phase: 'develop',
    shotFraming: 'wide_shot',
    cameraMotion: 'pan_left',
    durationSec: 4,
    zhActionHint: '温润光影横向摇镜回望主体与环境呼应，平复节奏并铺垫最终落版',
    enActionHint: 'smooth horizontal pan echoing the core motif in warm ambient light leading to resolution',
  },
  {
    zhTitle: '近景凝眸 · 情感共鸣',
    enTitle: 'Intimate Echo · Resonance',
    phase: 'detail',
    shotFraming: 'close_up',
    cameraMotion: 'handheld_cinema',
    durationSec: 4,
    zhActionHint: '细腻呼吸感特写聚焦主体神韵与余光，传递克制而直击人心的品牌/故事温度',
    enActionHint: 'subtle intimate close-up lingering on emotional warmth and refined tactile sheen',
  },
  {
    zhTitle: '缓拉收束 · 视觉归位',
    enTitle: 'Pullback Resolve · Spatial Closure',
    phase: 'resolve',
    shotFraming: 'medium_shot',
    cameraMotion: 'tilt_down',
    durationSec: 5,
    zhActionHint: '镜头平稳俯摇将主体重新安放于通透开阔画幅中，完成首尾呼应的视觉闭环',
    enActionHint: 'graceful downward tilt placing the subject back into an airy balanced frame for narrative closure',
  },
  {
    zhTitle: '收尾定格 · 品牌落版',
    enTitle: 'Closing Hero Frame · Final Hold',
    phase: 'resolve',
    shotFraming: 'wide_shot',
    cameraMotion: 'dolly_out',
    durationSec: 5,
    zhActionHint: '极具辨识度的居中留白定格构图，光线柔和澄澈，适合最终标题或品牌标志自然落版',
    enActionHint: 'memorable balanced hero frame with serene negative space ideal for clean final title lockup',
  },
];

function selectBeatSequence(count: number): BeatTemplate[] {
  const clamped = Math.max(3, Math.min(12, Math.round(count)));
  if (clamped === 3) {
    return [MASTER_BEAT_POOL[0], MASTER_BEAT_POOL[2], MASTER_BEAT_POOL[11]];
  }
  if (clamped === 4) {
    return [MASTER_BEAT_POOL[0], MASTER_BEAT_POOL[2], MASTER_BEAT_POOL[6], MASTER_BEAT_POOL[11]];
  }
  if (clamped === 5) {
    return [
      MASTER_BEAT_POOL[0],
      MASTER_BEAT_POOL[1],
      MASTER_BEAT_POOL[2],
      MASTER_BEAT_POOL[6],
      MASTER_BEAT_POOL[11],
    ];
  }
  if (clamped === 6) {
    return [
      MASTER_BEAT_POOL[0],
      MASTER_BEAT_POOL[1],
      MASTER_BEAT_POOL[2],
      MASTER_BEAT_POOL[4],
      MASTER_BEAT_POOL[6],
      MASTER_BEAT_POOL[11],
    ];
  }
  if (clamped === 12) {
    return [...MASTER_BEAT_POOL];
  }
  // 7..11: always keep opening (0), climax (6), and closing (11), distribute middle beats evenly
  const middleCandidates = [1, 2, 3, 4, 5, 7, 8, 9, 10];
  const needMiddle = clamped - 3;
  const chosenIndices = new Set<number>([0, 6, 11]);
  for (let i = 0; i < needMiddle; i++) {
    const pos = Math.round((i * (middleCandidates.length - 1)) / Math.max(1, needMiddle - 1));
    chosenIndices.add(middleCandidates[pos]);
  }
  // Fill if rounding caused collision
  for (const idx of middleCandidates) {
    if (chosenIndices.size >= clamped) break;
    chosenIndices.add(idx);
  }
  return Array.from(chosenIndices)
    .sort((a, b) => a - b)
    .map((idx) => MASTER_BEAT_POOL[idx]);
}

function splitConceptClauses(concept: string): string[] {
  const cleaned = concept.trim().replace(/\s+/g, ' ');
  const parts = cleaned
    .split(/[。！？.!?\n；;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  if (parts.length >= 2) return parts;
  const commaParts = cleaned
    .split(/[，,、]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  if (commaParts.length >= 2) return commaParts;
  return [cleaned];
}

function deriveProjectTitle(concept: string, zh: boolean): string {
  const firstLine = concept.trim().split(/[\n。！？.!?]/)[0]?.trim() || concept.trim();
  const compact = firstLine.replace(/^[\s《「【"'“]+|[\s》」】"'”]+$/g, '');
  if (compact.length <= 24) {
    return zh ? `${compact} · 分镜脚本` : `${compact} · Storyboard`;
  }
  return zh ? `${compact.slice(0, 22)}… · 分镜脚本` : `${compact.slice(0, 26)}… · Storyboard`;
}

function pickIngredientsForPhase(
  phase: BeatTemplate['phase'],
  ingredients: FlowPromptIngredientInput[]
): FlowPromptIngredientInput[] {
  if (ingredients.length === 0) return [];
  const characters = ingredients.filter((i) => i.category === 'character');
  const objects = ingredients.filter((i) => i.category === 'object' || i.category === 'ingredient');
  const locations = ingredients.filter((i) => i.category === 'location');
  const styles = ingredients.filter((i) => i.category === 'style');

  const picked: FlowPromptIngredientInput[] = [];
  const pushUnique = (list: FlowPromptIngredientInput[]) => {
    for (const item of list) {
      if (picked.length >= 3) break;
      if (!picked.some((p) => p.name === item.name)) {
        picked.push(item);
      }
    }
  };

  if (phase === 'establish') {
    pushUnique(locations);
    pushUnique(styles);
    pushUnique(characters);
    pushUnique(objects);
  } else if (phase === 'detail') {
    pushUnique(objects);
    pushUnique(characters);
    pushUnique(styles);
  } else if (phase === 'climax') {
    pushUnique(characters);
    pushUnique(objects);
    pushUnique(locations);
    pushUnique(styles);
  } else if (phase === 'resolve') {
    pushUnique(objects);
    pushUnique(locations);
    pushUnique(styles);
    pushUnique(characters);
  } else {
    pushUnique(characters);
    pushUnique(objects);
    pushUnique(locations);
    pushUnique(styles);
  }

  return picked.slice(0, 3);
}

export function breakdownStoryboard(input: BreakdownStoryboardInput): BreakdownStoryboardResult {
  const concept = (input.concept || '').trim();
  const zh = isChineseDominant(concept);
  const shotCount = Math.max(3, Math.min(12, Math.round(input.shotCount || 4)));
  const styleKey = normalizeStyleKey(input.style);
  const styleProfile = STYLE_PROFILES[styleKey] ?? STYLE_PROFILES.cinematic;
  const aspectRatio = (input.aspectRatio || '16:9').trim();
  const ratioDirective = ASPECT_RATIO_DIRECTIVES[aspectRatio] ?? ASPECT_RATIO_DIRECTIVES['16:9'];
  const ingredients = Array.isArray(input.ingredients)
    ? input.ingredients
        .filter((item) => item && typeof item.name === 'string' && item.name.trim().length > 0)
        .map((item) => ({
          name: item.name.trim().replace(/^@+/, ''),
          category: (item.category || 'ingredient').trim(),
          description: (item.description || '').trim(),
        }))
    : [];

  const clauses = splitConceptClauses(concept);
  const beats = selectBeatSequence(shotCount);

  const shots: FlowStoryboardShotItem[] = beats.map((beat, idx) => {
    const clause = clauses[Math.min(clauses.length - 1, Math.floor((idx * clauses.length) / beats.length))];
    const shotIngredients = pickIngredientsForPhase(beat.phase, ingredients);
    const ingredientNames = shotIngredients.map((item) => item.name);

    const framingPreset = SHOT_FRAMING_PRESETS[beat.shotFraming] ?? SHOT_FRAMING_PRESETS.medium;
    const motionPreset = CAMERA_MOTION_PRESETS[beat.cameraMotion] ?? CAMERA_MOTION_PRESETS.dolly_in;

    const ingClause =
      shotIngredients.length > 0
        ? zh
          ? `贯穿绑定素材 ${shotIngredients
              .map((i) => (i.description ? `@${i.name}（${i.description}）` : `@${i.name}`))
              .join('、')}，严格保持外观质感一致`
          : `featuring consistent bound assets ${shotIngredients
              .map((i) => (i.description ? `@${i.name} (${i.description})` : `@${i.name}`))
              .join(', ')}`
        : '';

    const promptParts = zh
      ? [
          `围绕「${clause}」展开本镜叙事：${beat.zhActionHint}`,
          ingClause,
          framingPreset.zhDirective,
          motionPreset.zhDirective,
          styleProfile.zhVisual,
          ratioDirective.zh,
        ].filter(Boolean)
      : [
          `Focused on "${clause}": ${beat.enActionHint}`,
          ingClause,
          framingPreset.enDirective,
          motionPreset.enDirective,
          styleProfile.enVisual,
          ratioDirective.en,
        ].filter(Boolean);

    let suggestedMode: FlowStoryboardSuggestedMode = 'text_to_video';
    if (ingredientNames.length > 0) {
      suggestedMode = 'ingredients_to_video';
    } else if (beat.phase === 'resolve' && shotCount >= 4) {
      suggestedMode = 'frames_to_video';
    }

    return {
      index: idx + 1,
      title: zh ? beat.zhTitle : beat.enTitle,
      shotFraming: beat.shotFraming,
      cameraMotion: beat.cameraMotion,
      durationSec: beat.durationSec,
      prompt: `${promptParts.join(zh ? '；' : ', ')}${zh ? '。' : '.'}`,
      suggestedMode,
      ingredientNames,
    };
  });

  const totalSec = shots.reduce((sum, s) => sum + s.durationSec, 0);
  const title = deriveProjectTitle(concept, zh);
  const summary = zh
    ? `共拆解 ${shots.length} 个电影级分镜（预计成片约 ${totalSec} 秒 · ${aspectRatio} · ${styleProfile.zhName}），遵循「建立镜头 → 细节推进 → 视觉高潮 → 收尾定格」标准叙事弧线${ingredients.length > 0 ? `，已智能编排 ${ingredients.length} 个 @素材 跨镜一致性锚点` : ''}。`
    : `Structured into ${shots.length} cinematic shots (~${totalSec}s total · ${aspectRatio}) following an Establishing -> Detail -> Climax -> Hero Resolve arc${ingredients.length > 0 ? ` with ${ingredients.length} bound @asset continuity anchors` : ''}.`;

  return {
    title,
    summary,
    shots,
  };
}
