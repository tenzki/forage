import { getProviderCapabilities } from '@forage/pi-runtime'
import {
  MODEL_PROVIDERS, supportsProviderSelection, type ComputeProfile, type ModelProvider,
} from '@forage/agent-contracts'
import type { CredentialMetadata } from '@forage/protocol'
import type { AgentStore, PublishedComputeProfile } from '../agentStore.js'
import type { ServerCredentialService } from '../credentialService.js'
import { RepositoryError } from '../errors.js'

const ALL_MODEL_PROVIDERS: readonly ModelProvider[] = MODEL_PROVIDERS.map((provider) => provider.id)

interface OutlineScope { ownerId: string; outlineId: string }

/** Decides whether an outline's server compute can run: provider support, credential state and model availability. */
export class ComputeReadiness {
  readonly supportedProviders: readonly ModelProvider[] = ALL_MODEL_PROVIDERS

  constructor(private readonly dependencies: {
    agentStore: Pick<AgentStore, 'currentComputeProfile'>
    credentialService?: ServerCredentialService
  }) {}

  capabilities() {
    return getProviderCapabilities(this.supportedProviders)
  }

  credentials(): ServerCredentialService {
    if (!this.dependencies.credentialService) throw new RepositoryError('conflict', 'Server credential providers are not configured.')
    return this.dependencies.credentialService
  }

  requireSupportedProvider(provider: ModelProvider): void {
    if (!this.supportedProviders.includes(provider)) {
      throw new RepositoryError('capability_unavailable', 'This server does not support the selected provider.')
    }
  }

  supportsSelection(profile: ComputeProfile): boolean {
    return supportsProviderSelection(this.capabilities(), profile)
  }

  /** The credential a profile names, once it is proven publishable for this outline. */
  async requirePublishable(scope: OutlineScope, profile: ComputeProfile): Promise<CredentialMetadata> {
    this.requireSupportedProvider(profile.provider)
    const credential = await this.credentials().metadata(profile.credentialRef, scope.ownerId, scope.outlineId)
    if (credential.provider !== profile.provider) throw new RepositoryError('compute_unavailable', 'Compute provider does not match the selected credential.', 'choose_credential')
    if (credential.status !== 'connected') throw new RepositoryError('compute_unavailable', 'Connect the selected provider account first.', 'connect_credential')
    if (!this.supportsSelection(profile)) throw new RepositoryError('compute_unavailable', 'Model is unavailable for the selected provider.', 'configure_compute')
    return credential
  }

  /** The published compute profile, or the reason a run cannot use it. */
  async requireRunnable(scope: OutlineScope): Promise<PublishedComputeProfile> {
    const compute = await this.dependencies.agentStore.currentComputeProfile(scope.outlineId)
    if (!compute) throw new RepositoryError('compute_unavailable', 'No server compute profile is configured.', 'configure_compute')
    const credential = await this.credentials().metadata(compute.profile.credentialRef, scope.ownerId, scope.outlineId)
    if (credential.status !== 'connected') throw new RepositoryError('compute_unavailable', 'The server compute credential is not connected.', 'connect_credential')
    if (credential.provider !== compute.profile.provider) throw new RepositoryError('compute_unavailable', 'The compute profile credential provider does not match.', 'configure_compute')
    if (!this.supportsSelection(compute.profile)) throw new RepositoryError('compute_unavailable', 'Model is unavailable for the selected provider.', 'configure_compute')
    return compute
  }

  async isReady(scope: OutlineScope, compute: PublishedComputeProfile | null): Promise<boolean> {
    if (!compute) return false
    const credential = await this.credentials().metadata(compute.profile.credentialRef, scope.ownerId, scope.outlineId)
    return credential.status === 'connected' && credential.provider === compute.profile.provider && this.supportsSelection(compute.profile)
  }
}
