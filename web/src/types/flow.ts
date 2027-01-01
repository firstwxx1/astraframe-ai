import type { AuthOrg, GenerationJob, JobOutputItem } from './api';

export type FlowMode =
  | 'text_to_video'
  | 'frames_to_video'
  | 'ingredients_to_video'
  | 'create_image'
  | 'extend'
  | 'jump_to';

export type FlowAspectRatio = '16:9' | '9:16' | '1:1' | '4:3' | '3:4';

export type FlowAssetCategory =
  | 'character'
  | 'object'
  | 'style'
  | 'location'
  | 'frame'
  | 'extracted_frame'
  | 'ingredient';

export type FlowTransition = 'cut' | 'fade';
export type FlowExportType = 'mp4' | 'zip';
export type FlowExportResolution = '720p' | '1080p';
export type FlowExportFps = 24 | 30;

export type FlowJobOutput = JobOutputItem;

export interface FlowProject {
  id: string;
  org_id: string;
  user_id: string;
  title: string;
  description: string;
  aspect_ratio: FlowAspectRatio;
  cover_url: string | null;
  settings_json?: string;
  clip_count?: number;
  asset_count?: number;
  job_count?: number;
  created_at: string;
  updated_at: string;
}

export interface FlowProjectListResponse {
  projects: FlowProject[];
  ffmpegAvailable: boolean;
}

export interface FlowCreateProjectPayload {
  title: string;
  description?: string;
  aspect_ratio?: FlowAspectRatio;
  settings_json?: string;
}

export interface FlowUpdateProjectPayload {
  title?: string;
  description?: string;
  aspect_ratio?: FlowAspectRatio;
  cover_url?: string | null;
  settings_json?: string;
}

export interface FlowAsset {
  id: string;
  project_id: string | null;
  name: string;
  category: FlowAssetCategory;
  description: string;
  source_type: 'upload' | 'generated' | 'extracted_frame';
  source_job_id?: string | null;
  mime_type: string;
  width: number;
  height: number;
  size_bytes: number;
  url: string;
  thumbUrl: string;
  created_at: string;
}

export interface FlowUploadAssetMeta {
  name: string;
  category: FlowAssetCategory;
  projectId?: string;
  description?: string;
}

export interface FlowCreateAssetFromJobPayload {
  job_id: string;
  output_index?: number;
  project_id?: string | null;
  name?: string;
  category?: FlowAssetCategory;
  description?: string;
  batch_item_id?: string;
}

export interface FlowExtractFramePayload {
  project_id?: string | null;
  job_id: string;
  timestamp_sec?: number | 'last';
  name?: string;
  fallback_image_base64?: string;
}

export interface FlowExtractFrameResponse {
  asset: FlowAsset;
  method: 'ffmpeg' | 'client_canvas';
}

export interface FlowUpdateAssetPayload {
  name?: string;
  category?: FlowAssetCategory;
  description?: string;
}

export interface FlowJobParams {
  aspect_ratio?: FlowAspectRatio;
  seed?: number;
  camera_motion?: string;
  shot_framing?: string;
  start_frame_asset_id?: string | null;
  end_frame_asset_id?: string | null;
  ingredient_asset_ids?: string[];
  with_audio?: boolean;
  degraded_fields?: string[];
  upstream_status?: string;
  upstream_stage?: string;
}

export interface FlowJob extends GenerationJob {
  project_id?: string | null;
  flow_mode: FlowMode | 'standard';
  stack_id?: string | null;
  parent_job_id?: string | null;
  is_favorite: boolean;
  poster_thumb_url?: string | null;
  params: FlowJobParams;
}

export interface FlowSceneClip {
  id: string;
  project_id: string;
  job_id: string;
  output_index: number;
  media_type: 'video' | 'image';
  title: string;
  position: number;
  duration_sec: number;
  trim_start_sec: number;
  trim_end_sec: number;
  transition: FlowTransition;
  notes: string;
  url: string;
  thumbUrl?: string;
  posterUrl?: string;
  prompt?: string;
  model_name?: string;
  created_at: string;
  updated_at: string;
}

export interface FlowAddClipPayload {
  job_id: string;
  output_index?: number;
  title?: string;
  duration_sec?: number;
  trim_start_sec?: number;
  trim_end_sec?: number;
  transition?: FlowTransition;
  notes?: string;
  insert_after_clip_id?: string | null;
}

export interface FlowUpdateClipPayload {
  title?: string;
  trim_start_sec?: number;
  trim_end_sec?: number;
  transition?: FlowTransition;
  notes?: string;
}

export interface FlowExport {
  id: string;
  project_id: string;
  export_type: FlowExportType;
  status: 'queued' | 'processing' | 'succeeded' | 'failed';
  progress: number;
  resolution: string;
  aspect_ratio: FlowAspectRatio | string;
  fps: number;
  clip_count: number;
  total_duration_sec: number;
  file_size_bytes: number;
  downloadUrl?: string | null;
  error_message?: string | null;
  created_at: string;
  completed_at?: string | null;
}

export interface FlowCreateExportPayload {
  export_type: FlowExportType;
  resolution?: FlowExportResolution;
  aspect_ratio?: FlowAspectRatio;
  fps?: FlowExportFps;
}

export interface FlowWorkspaceData {
  project: FlowProject;
  jobs: FlowJob[];
  assets: FlowAsset[];
  clips: FlowSceneClip[];
  exports: FlowExport[];
  ffmpegAvailable: boolean;
}

export interface FlowGeneratePayload {
  flow_mode: FlowMode;
  model_id: string;
  prompt: string;
  negative_prompt?: string;
  aspect_ratio?: FlowAspectRatio;
  resolution?: string;
  duration_seconds?: number;
  with_audio?: boolean;
  fps?: 8 | 16 | 24 | 30;
  count?: number;
  seed?: number;
  camera_motion?: string;
  shot_framing?: string;
  start_frame_asset_id?: string | null;
  end_frame_asset_id?: string | null;
  ingredient_asset_ids?: string[];
  parent_job_id?: string | null;
  auto_add_to_scene?: boolean;
  insert_after_clip_id?: string | null;
}

export interface FlowGenerateResponse {
  stack_id: string;
  jobs: FlowJob[];
  degraded_fields: string[];
  auto_added_clips: FlowSceneClip[];
  org?: AuthOrg;
}

export interface FlowEnhancePayload {
  prompt: string;
  mode: FlowMode;
  cameraMotion?: string;
  shotFraming?: string;
  aspectRatio?: FlowAspectRatio;
  ingredients?: Array<{ name: string; category: string; description?: string }>;
}

export interface FlowEnhanceResponse {
  enhancedPrompt: string;
  addedDirectives: string[];
  notes: string;
}

export interface FlowStoryboardPayload {
  concept: string;
  shotCount: number;
  style?: string;
  aspectRatio?: FlowAspectRatio;
  ingredients?: Array<{ name: string; category: string; description?: string }>;
}

export interface FlowStoryboardShot {
  index: number;
  title: string;
  shotFraming: string;
  cameraMotion: string;
  durationSec: number;
  prompt: string;
  suggestedMode: 'text_to_video' | 'frames_to_video' | 'ingredients_to_video' | 'create_image';
  ingredientNames: string[];
}

export interface FlowStoryboardResponse {
  title: string;
  summary: string;
  shots: FlowStoryboardShot[];
}
