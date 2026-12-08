export interface Receipt {
    partNumber: number;
    etag: string;
}
export interface SavedUpload {
    requestId: string;
    operationId: string;
    key: string;
    uploadId: string;
    endpoint: string;
    size: number;
    partSize: number;
    parts: Receipt[];
}
export interface UploadOptions {
    name: string;
    file: Blob;
    saved?: SavedUpload | null;
    progress?: (fraction: number) => void;
    complete?: (response: Response, key: string) => void;
    error?: (message: string) => void;
    /** Called after the server confirms a receipt. A pause must honor the abort signal. */
    onSaved?: (partNumber: number, signal: AbortSignal) => void | Promise<void>;
}
export default class Rehydrate {
    #private;
    setup({ endpoint, partSize }: {
        endpoint: string;
        partSize?: number;
    }): void;
    count(): number;
    /** Fixed-layout protocols may supply dimensions omitted from older session responses. */
    findSaved(layout?: Pick<SavedUpload, 'size' | 'partSize'>): Promise<SavedUpload | null>;
    discard(saved: SavedUpload): Promise<void>;
    add(options: UploadOptions): Promise<string>;
    cancel(): Promise<void>;
}
