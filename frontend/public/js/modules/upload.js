import { runTransferPhase } from './phase.js';

export function measureUpload() {
    return runTransferPhase('upload');
}
