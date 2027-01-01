import type { FlowAspectRatio, FlowAssetCategory, FlowMode } from '@/types/flow';

export interface FlowCameraMotionPreset {
  id: string;
  label: string;
  enLabel: string;
  desc: string;
  promptFragment: string;
  direction:
    | 'in'
    | 'out'
    | 'left'
    | 'right'
    | 'up'
    | 'down'
    | 'orbit_left'
    | 'orbit_right'
    | 'crane'
    | 'follow'
    | 'handheld'
    | 'static';
}

export interface FlowShotFramingPreset {
  id: string;
  label: string;
  enLabel: string;
  desc: string;
  promptFragment: string;
}

export interface FlowAspectRatioPreset {
  id: FlowAspectRatio;
  label: string;
  shortLabel: string;
  desc: string;
  widthRatio: number;
  heightRatio: number;
  imageSizeHint: string;
}

export interface FlowAssetCategoryMeta {
  id: FlowAssetCategory;
  label: string;
  shortLabel: string;
  desc: string;
  badgeClass: string;
  dotClass: string;
}

export interface FlowTvInspiration {
  id: string;
  title: string;
  subtitle: string;
  category: string;
  mode: FlowMode;
  modeLabel: string;
  aspectRatio: FlowAspectRatio;
  durationLabel: string;
  cameraMotion: string;
  shotFraming: string;
  prompt: string;
  shotNotes: string;
  tags: string[];
  coverGradient: string;
  accentColor: string;
  visualPattern:
    | 'aurora-glass'
    | 'studio-product'
    | 'cinema-horizon'
    | 'macro-botanical'
    | 'editorial-portrait'
    | 'architecture-light'
    | 'kinetic-silk'
    | 'orbital-craft';
}

export const FLOW_CAMERA_MOTIONS: FlowCameraMotionPreset[] = [
  {
    id: 'dolly_in',
    label: '推镜头',
    enLabel: 'Dolly In',
    desc: '平稳向前推进，聚焦主体细节与情绪张力',
    promptFragment: 'smooth cinematic dolly-in camera movement toward the subject',
    direction: 'in',
  },
  {
    id: 'dolly_out',
    label: '拉镜头',
    enLabel: 'Dolly Out',
    desc: '缓缓向后拉远，揭示完整空间与环境氛围',
    promptFragment: 'slow graceful dolly-out pullback revealing the surrounding environment',
    direction: 'out',
  },
  {
    id: 'pan_left',
    label: '左摇镜头',
    enLabel: 'Pan Left',
    desc: '镜头水平向左匀速平移扫视场景',
    promptFragment: 'steady horizontal camera pan to the left across the scene',
    direction: 'left',
  },
  {
    id: 'pan_right',
    label: '右摇镜头',
    enLabel: 'Pan Right',
    desc: '镜头水平向右匀速平移展开叙事',
    promptFragment: 'steady horizontal camera pan to the right unveiling visual details',
    direction: 'right',
  },
  {
    id: 'tilt_up',
    label: '上摇仰拍',
    enLabel: 'Tilt Up',
    desc: '镜头自下而上缓慢抬升，凸显建筑或主体气势',
    promptFragment: 'controlled upward camera tilt from foreground to skyline',
    direction: 'up',
  },
  {
    id: 'tilt_down',
    label: '下摇俯拍',
    enLabel: 'Tilt Down',
    desc: '镜头自上而下优雅俯摇，切入桌面或焦点物体',
    promptFragment: 'smooth downward camera tilt settling on the centerpiece subject',
    direction: 'down',
  },
  {
    id: 'orbit_left',
    label: '左向环绕',
    enLabel: 'Orbit Left',
    desc: '沿圆弧向左环绕主体拍摄，商业大片质感',
    promptFragment: 'cinematic 180-degree counter-clockwise orbital camera arc around the subject',
    direction: 'orbit_left',
  },
  {
    id: 'orbit_right',
    label: '右向环绕',
    enLabel: 'Orbit Right',
    desc: '沿圆弧向右环绕展示 360° 立体轮廓与光影',
    promptFragment: 'cinematic clockwise orbital camera sweep showcasing three-dimensional lighting',
    direction: 'orbit_right',
  },
  {
    id: 'crane_up',
    label: '升降摇臂',
    enLabel: 'Crane Up',
    desc: '摇臂凌空拉升，呈现宏大开场或史诗收尾',
    promptFragment: 'sweeping crane shot rising high above the scene with epic scale',
    direction: 'crane',
  },
  {
    id: 'tracking_follow',
    label: '电影跟拍',
    enLabel: 'Tracking Follow',
    desc: '与运动主体保持恒定距离同步跟拍，沉浸感拉满',
    promptFragment: 'fluid gimbal tracking shot following the moving subject in parallel',
    direction: 'follow',
  },
  {
    id: 'handheld_cinema',
    label: '手持纪实',
    enLabel: 'Handheld Cinema',
    desc: '细微自然呼吸感运镜，适合人文纪录与生活广告',
    promptFragment: 'subtle organic handheld cinema camera movement with documentary intimacy',
    direction: 'handheld',
  },
  {
    id: 'static_locked',
    label: '固定三脚架',
    enLabel: 'Static Tripod',
    desc: '机位完全锁定，突出画面内部光影流动与物体运动',
    promptFragment: 'locked-off static tripod composition letting internal motion take center stage',
    direction: 'static',
  },
];

export const FLOW_SHOT_FRAMINGS: FlowShotFramingPreset[] = [
  {
    id: 'extreme_wide',
    label: '大远景',
    enLabel: 'Extreme Wide',
    desc: '宏阔环境建立镜头，交代世界观与空间尺度',
    promptFragment: 'extreme wide establishing shot with expansive spatial depth',
  },
  {
    id: 'wide_shot',
    label: '全景构图',
    enLabel: 'Wide Shot',
    desc: '完整呈现主体与周边场景互动关系',
    promptFragment: 'balanced wide shot capturing full subject posture and architectural backdrop',
  },
  {
    id: 'medium_shot',
    label: '中景叙事',
    enLabel: 'Medium Shot',
    desc: '经典影视叙事景别，兼顾表情动作与环境信息',
    promptFragment: 'cinematic medium shot framing the subject from waist up with shallow depth',
  },
  {
    id: 'medium_close_up',
    label: '中近景',
    enLabel: 'Medium Close-Up',
    desc: '凸显人物微表情、服饰质感或核心产品形态',
    promptFragment: 'expressive medium close-up shot with soft natural bokeh',
  },
  {
    id: 'close_up',
    label: '细节特写',
    enLabel: 'Close-Up',
    desc: '饱满特写镜头，强冲击力展现材质纹理与情绪',
    promptFragment: 'intimate close-up framing highlighting surface texture and rim light',
  },
  {
    id: 'macro_detail',
    label: '商业微距',
    enLabel: 'Macro Detail',
    desc: '100mm 微距棚拍镜头，水珠、金属、丝绸纤毫毕现',
    promptFragment: 'ultra-crisp commercial macro lens shot revealing microscopic surface detail',
  },
];

export const FLOW_ASPECT_RATIOS: FlowAspectRatioPreset[] = [
  {
    id: '16:9',
    label: '16:9 横屏电影',
    shortLabel: '16:9',
    desc: 'YouTube / 宣传片 / 宽银幕视频首选',
    widthRatio: 16,
    heightRatio: 9,
    imageSizeHint: '1536x1024',
  },
  {
    id: '9:16',
    label: '9:16 竖屏短视频',
    shortLabel: '9:16',
    desc: '抖音 / 小红书 / Reels 竖屏满屏体验',
    widthRatio: 9,
    heightRatio: 16,
    imageSizeHint: '1024x1536',
  },
  {
    id: '1:1',
    label: '1:1 电商方图',
    shortLabel: '1:1',
    desc: '电商主图 / 社交卡片 / 品牌视觉',
    widthRatio: 1,
    heightRatio: 1,
    imageSizeHint: '1024x1024',
  },
  {
    id: '4:3',
    label: '4:3 复古画幅',
    shortLabel: '4:3',
    desc: '艺术画册 / 商业海报 / 纪录片质感',
    widthRatio: 4,
    heightRatio: 3,
    imageSizeHint: '1536x1024',
  },
  {
    id: '3:4',
    label: '3:4 竖版海报',
    shortLabel: '3:4',
    desc: '小红书图文封面 / 时尚杂志立幅',
    widthRatio: 3,
    heightRatio: 4,
    imageSizeHint: '1024x1536',
  },
];

export const FLOW_ASSET_CATEGORIES: FlowAssetCategoryMeta[] = [
  {
    id: 'character',
    label: '角色人物',
    shortLabel: '角色',
    desc: '固定人物长相、穿搭与神态，跨镜头保持角色一致性',
    badgeClass: 'bg-blue-50 text-[#1D4ED8] border-blue-200',
    dotClass: 'bg-[#2563EB]',
  },
  {
    id: 'object',
    label: '商品道具',
    shortLabel: '道具',
    desc: '锁定商品瓶身、包装或核心道具外观，适合电商广告',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    dotClass: 'bg-emerald-500',
  },
  {
    id: 'style',
    label: '视觉风格',
    shortLabel: '风格',
    desc: '统一整部短片的色调、胶片质感与美术参考方向',
    badgeClass: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    dotClass: 'bg-indigo-500',
  },
  {
    id: 'location',
    label: '空间场景',
    shortLabel: '场景',
    desc: '维持建筑、室内布景或外景地貌在多镜间连贯一致',
    badgeClass: 'bg-sky-50 text-sky-700 border-sky-200',
    dotClass: 'bg-sky-500',
  },
  {
    id: 'frame',
    label: '首尾关键帧',
    shortLabel: '首尾帧',
    desc: '作为首帧或尾帧锚点，精确控制镜头起止画面',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    dotClass: 'bg-amber-500',
  },
  {
    id: 'extracted_frame',
    label: '提取尾帧',
    shortLabel: '尾帧',
    desc: '从既有视频精准截取的画面，一键用于 Extend 续写',
    badgeClass: 'bg-teal-50 text-teal-700 border-teal-200',
    dotClass: 'bg-teal-500',
  },
  {
    id: 'ingredient',
    label: '通用素材',
    shortLabel: '素材',
    desc: '可直接在提示词中用 @名称 唤起引用的通用创意元素',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
    dotClass: 'bg-slate-500',
  },
];

export const FLOW_TV_INSPIRATIONS: FlowTvInspiration[] = [
  {
    id: 'insp-glass-perfume',
    title: '晨光冰川香水商业棚拍',
    subtitle: '高折射水晶瓶身 · 环绕微距广告大片',
    category: '电商商业广告',
    mode: 'text_to_video',
    modeLabel: '文生视频',
    aspectRatio: '16:9',
    durationLabel: '8s · 1080p',
    cameraMotion: 'orbit_right',
    shotFraming: 'macro_detail',
    prompt:
      '晨光穿透极简主义透明玻璃香水瓶，清澈水波在白色大理石台面泛起金色焦散折射，细腻冰雾缓缓漫过瓶身边缘，商业级高定棚拍光影，8K 电影级清晰质感',
    shotNotes: '右向环绕 + 商业微距，适合品牌主视觉开场镜',
    tags: ['商品大片', '高定棚拍', '焦散光影'],
    coverGradient: 'from-[#EFF6FF] via-[#E0F2FE] to-[#F8FAFC]',
    accentColor: '#2563EB',
    visualPattern: 'studio-product',
  },
  {
    id: 'insp-tea-mist',
    title: '新中式青瓷茶饮沸水升腾',
    subtitle: '慢动作液体丝滑美学 · 东方禅意白昼光影',
    category: '餐饮品牌视觉',
    mode: 'text_to_video',
    modeLabel: '文生视频',
    aspectRatio: '9:16',
    durationLabel: '5s · 1080p',
    cameraMotion: 'dolly_in',
    shotFraming: 'close_up',
    prompt:
      '手执素白瓷壶将琥珀色明前龙井缓缓注入透明冰裂纹茶杯，茶叶在水中舒展翻涌，温润日光斜照过木格窗棂形成丁达尔光束，轻盈水汽慢动作升腾，极简高级东方美学',
    shotNotes: '推镜头 + 细节特写，适配竖屏种草与门店立屏',
    tags: ['慢动作', '新中式', '9:16 竖屏'],
    coverGradient: 'from-[#ECFDF5] via-[#F0FDF4] to-[#F8FAFC]',
    accentColor: '#059669',
    visualPattern: 'macro-botanical',
  },
  {
    id: 'insp-frames-architecture',
    title: '极光玻璃美术馆日出流转',
    subtitle: '首尾帧精准起止 · 建筑空间延时电影感',
    category: '建筑与空间',
    mode: 'frames_to_video',
    modeLabel: '首尾帧生视频',
    aspectRatio: '16:9',
    durationLabel: '8s · 1080p',
    cameraMotion: 'tilt_up',
    shotFraming: 'extreme_wide',
    prompt:
      '洁白极简现代美术馆中庭，清晨湛蓝微光逐渐过渡为温暖金色晨曦，几何天窗在抛光水磨石地面投下缓慢移动的光影长廊，空间静谧而富有建筑史诗感',
    shotNotes: '首尾帧锁定清晨与日出两帧，上摇仰拍建立空间秩序',
    tags: ['首尾帧过渡', '建筑美学', '延时质感'],
    coverGradient: 'from-[#F1F5F9] via-[#E0E7FF] to-[#F8FAFC]',
    accentColor: '#4F46E5',
    visualPattern: 'architecture-light',
  },
  {
    id: 'insp-character-consistent',
    title: '海滨列车窗畔一致性角色短片',
    subtitle: '@角色 + @场景 双素材锁定 · 电影级跟拍叙事',
    category: '角色一致叙事',
    mode: 'ingredients_to_video',
    modeLabel: '素材生视频',
    aspectRatio: '16:9',
    durationLabel: '8s · 1080p',
    cameraMotion: 'tracking_follow',
    shotFraming: 'medium_close_up',
    prompt:
      '身着米白亚麻风衣的年轻旅人靠在沿海岸线疾驰的浅色观光列车窗边，海风轻拂发丝，窗外蔚蓝海面波光粼粼与洁白云层飞速掠过，柔和胶片日光色调，温暖细腻电影叙事',
    shotNotes: '绑定角色与场景素材，多镜头剪辑保持人物相貌服饰一致',
    tags: ['角色一致性', '胶片叙事', '可续写分镜'],
    coverGradient: 'from-[#E0F2FE] via-[#EEF2FF] to-[#FFFBEB]',
    accentColor: '#0284C7',
    visualPattern: 'editorial-portrait',
  },
  {
    id: 'insp-silk-kinetic',
    title: '失重银白丝绸流体抽象雕塑',
    subtitle: '科技发布会开场动效 · 丝滑物理布料模拟',
    category: '发布会动效',
    mode: 'text_to_video',
    modeLabel: '文生视频',
    aspectRatio: '16:9',
    durationLabel: '6s · 4K',
    cameraMotion: 'pan_right',
    shotFraming: 'wide_shot',
    prompt:
      '洁净柔和白昼摄影棚中，半透明珍珠白与淡冰蓝色丝绸在微风中呈失重波浪翻涌，如液态玻璃般反射极光淡蓝高光，极简工业设计发布会主视觉动画，流畅 30fps',
    shotNotes: '右摇全景，非常适合科技产品官网 Hero 或 Keynote 过场',
    tags: ['极简科技', '流体美学', '发布会视觉'],
    coverGradient: 'from-[#F0F9FF] via-[#EFF6FF] to-[#EEF2FF]',
    accentColor: '#2563EB',
    visualPattern: 'kinetic-silk',
  },
  {
    id: 'insp-alpine-drone',
    title: '阿尔卑斯雪岭云海航拍建立镜',
    subtitle: '摇臂凌空拉升 · 户外品牌自然纪录片开场',
    category: '自然与文旅',
    mode: 'text_to_video',
    modeLabel: '文生视频',
    aspectRatio: '16:9',
    durationLabel: '8s · 1080p',
    cameraMotion: 'crane_up',
    shotFraming: 'extreme_wide',
    prompt:
      '航拍视角缓缓掠过清晨雪山山脊与流动的乳白色云海，淡金色阳光点亮皑皑冰峰与山谷碧蓝冰川湖泊，空气清冽通透，国家地理纪录片级自然光影与广角景深',
    shotNotes: '升降摇臂 + 大远景，做全片第 1 镜建立宏大格局',
    tags: ['航拍史诗', '自然纪录片', '建立镜头'],
    coverGradient: 'from-[#ECFEFF] via-[#EFF6FF] to-[#F8FAFC]',
    accentColor: '#0891B2',
    visualPattern: 'cinema-horizon',
  },
  {
    id: 'insp-ceramic-poster',
    title: '北欧极简手作陶艺电商海报',
    subtitle: '高定平面生图 · 可一键升格为首帧做动态视频',
    category: '商业海报生图',
    mode: 'create_image',
    modeLabel: '创作图像',
    aspectRatio: '3:4',
    durationLabel: '2K 静帧',
    cameraMotion: 'static_locked',
    shotFraming: 'medium_shot',
    prompt:
      '极简北欧风手作哑光米白陶器与干枝尤加利叶摆放在暖灰石灰石底座上，柔和百叶窗自然侧光投射细腻几何阴影，高级杂志封面构图，留白克制，商用电商主图质感',
    shotNotes: '先用「创作图像」出 4 个版本挑最佳构图，再一键「设为首帧」转视频',
    tags: ['图生视频起点', '电商主图', '3:4 竖幅'],
    coverGradient: 'from-[#FFFBEB] via-[#FEF3C7]/45 to-[#F8FAFC]',
    accentColor: '#D97706',
    visualPattern: 'aurora-glass',
  },
  {
    id: 'insp-watch-craft',
    title: '精密机械腕表机芯齿轮运镜',
    subtitle: '高精金属拉丝纹理 · 奢品商业微距短片',
    category: '精密工业奢品',
    mode: 'text_to_video',
    modeLabel: '文生视频',
    aspectRatio: '1:1',
    durationLabel: '5s · 1080p',
    cameraMotion: 'orbit_left',
    shotFraming: 'macro_detail',
    prompt:
      '微距镜头贴近瑞士机械腕表镂空表盘，银色拉丝精钢齿轮与蓝钢指针精准咬合运转，蓝宝石镜面折射纯净白色柔光箱边缘高光，浅景深商业广告级锐度',
    shotNotes: '左向环绕 + 微距，极适合奢品、数码硬件与工业设计展示',
    tags: ['工业设计', '机械质感', '1:1 社交方图'],
    coverGradient: 'from-[#F8FAFC] via-[#E2E8F0]/70 to-[#EFF6FF]',
    accentColor: '#1E40AF',
    visualPattern: 'orbital-craft',
  },
];

export const FLOW_MODE_META: Record<
  FlowMode | 'standard',
  { label: string; shortLabel: string; badgeClass: string }
> = {
  text_to_video: {
    label: '文生视频',
    shortLabel: '文生视频',
    badgeClass: 'bg-blue-50 text-[#1D4ED8] border-blue-200',
  },
  frames_to_video: {
    label: '首尾帧生视频',
    shortLabel: '首尾帧',
    badgeClass: 'bg-sky-50 text-sky-700 border-sky-200',
  },
  ingredients_to_video: {
    label: '素材生视频',
    shortLabel: '素材驱动',
    badgeClass: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  },
  create_image: {
    label: '创作图像',
    shortLabel: '创作图像',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  },
  extend: {
    label: '尾帧续写镜头',
    shortLabel: 'Extend 续写',
    badgeClass: 'bg-teal-50 text-teal-700 border-teal-200',
  },
  jump_to: {
    label: '跳切下一镜',
    shortLabel: 'Jump To 跳切',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
  },
  standard: {
    label: '标准生成',
    shortLabel: '标准',
    badgeClass: 'bg-slate-100 text-slate-600 border-slate-200',
  },
};

export function getCameraMotionById(id?: string | null): FlowCameraMotionPreset | undefined {
  if (!id) return undefined;
  return FLOW_CAMERA_MOTIONS.find((m) => m.id === id);
}

export function getShotFramingById(id?: string | null): FlowShotFramingPreset | undefined {
  if (!id) return undefined;
  return FLOW_SHOT_FRAMINGS.find((f) => f.id === id);
}

export function getFlowAssetCategoryMeta(category?: string | null): FlowAssetCategoryMeta {
  return (
    FLOW_ASSET_CATEGORIES.find((c) => c.id === category) ??
    FLOW_ASSET_CATEGORIES[FLOW_ASSET_CATEGORIES.length - 1]
  );
}

export function getFlowModeMeta(mode?: string | null) {
  if (mode && mode in FLOW_MODE_META) {
    return FLOW_MODE_META[mode as FlowMode | 'standard'];
  }
  return FLOW_MODE_META.standard;
}
