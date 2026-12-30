export const SUPPORTED_LANGUAGES = {
  en: 'English',
  hi: 'Hindi',
  mr: 'Marathi',
  gu: 'Gujarati',
  bn: 'Bengali',
  ta: 'Tamil',
  te: 'Telugu',
  kn: 'Kannada',
  ml: 'Malayalam',
  pa: 'Punjabi',
  ur: 'Urdu',
  or: 'Odia',
  as: 'Assamese',
  ks: 'Kashmiri',
  kok: 'Konkani',
  mai: 'Maithili',
  mni: 'Manipuri',
  ne: 'Nepali',
  sa: 'Sanskrit',
  sd: 'Sindhi',
  sat: 'Santali',
  brx: 'Bodo',
  doi: 'Dogri',
} as const;

export type LanguageCode = keyof typeof SUPPORTED_LANGUAGES;

export const SUPPORTED_FILE_TYPES = {
  // Documents
  PDF: 'application/pdf',
  TXT: 'text/plain',
  DOC: 'application/msword',
  DOCX: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',

  // Presentations
  PPT: 'application/vnd.ms-powerpoint',
  PPTX: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',

  // Images
  JPEG: 'image/jpeg',
  PNG: 'image/png',
  JPG: 'image/jpg',
  GIF: 'image/gif',
  WEBP: 'image/webp',
} as const;
