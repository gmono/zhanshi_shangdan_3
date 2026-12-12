// 共享母线仅携带最终图片标识，不包含图片内容、原图、前景或背景库。
export interface PhotoPreview { photoId: string; resourceId: string | null; version: number }
