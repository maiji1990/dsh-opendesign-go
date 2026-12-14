/**
 * Page → host channel for updating this plugin from its own repository.
 *
 * DSH exposes no plugin-wide "update" action to a third-party page, but the
 * Host already publishes `remote.pluginManager`, the same namespace the desktop
 * plugin manager itself calls. This module wraps the route that namespace offers
 * for a repository build and turns every answer into one sentence the page can
 * show:
 *
 * - **GitHub** (`removeBundle` + `installBundle('github:…#vX')`): this fork is
 *   not published to a registry, so its tags are the release ledger and this is
 *   the only route. The Host refuses to install a package name the profile
 *   already holds, so this route has to remove first — and therefore has to put
 *   the old version back if the install does not land. That restore is attempted
 *   here, and its outcome is reported rather than hidden.
 *
 * A failure is always returned as a message, never thrown: every one of these
 * calls can refuse for reasons the user needs to read (a release still inside
 * pnpm's minimum-release-age window, an incompatible DSH version, a network
 * fault), and a thrown error would surface as a broken settings page instead of
 * a sentence.
 *
 * @module dsh-opendesign-go/client/update-controller
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis';
/** One sentence describing what happened, plus whether it succeeded. */
export type UpdateOutcome = {
    readonly ok: true;
    readonly message: string;
} | {
    readonly ok: false;
    readonly message: string;
};
/** Executes one update route. */
export type RunUpdate = (version: string) => Promise<UpdateOutcome>;
/** Which step the channel reached, for diagnostics. */
export type UpdateChannelState = () => string;
/** How the Host applied one change. */
type Application = 'cancelled' | 'failed' | 'applied' | 'restart-required' | 'overridden';
/** The fields of `PluginChangeResult` this page reads. */
interface ChangeResult {
    readonly application?: Application;
    readonly error?: {
        readonly code?: string;
        readonly diagnostic?: string;
    };
    readonly version?: string;
    readonly packageResult?: {
        readonly kind?: string;
        readonly output?: string;
    };
    readonly restartReason?: string;
}
/**
 * Turn one `PluginChangeResult` into an outcome.
 * @param change - the result the Host answered with.
 * @param version - the version the change was for, when known.
 * @returns the outcome.
 */
export declare function changeOutcome(change: ChangeResult, version?: string): UpdateOutcome;
/**
 * Build the executor over the Host's plugin manager.
 *
 * The namespace is injected after mounting rather than required at activation:
 * declaring it in `inject` would park the whole settings page on a service the
 * shell may not have published yet, and the page is the only way to fix a
 * broken configuration.
 * @param ctx - client root context that has already been granted `remote`.
 * @returns the executor, a stage reader, and a promise settling when injected.
 */
export declare function updateCommands(ctx: ClientContext): {
    installFromGithub: RunUpdate;
    state: UpdateChannelState;
    ready: PromiseLike<unknown>;
};
export {};
