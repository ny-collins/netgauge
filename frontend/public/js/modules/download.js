import { runTransferPhase } from './phase.js';

export function measureDownload() {
    return runTransferPhase('download');
}
