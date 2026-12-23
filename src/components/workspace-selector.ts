import { LitElement, html } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { initializeYDoc, getWorkspacesMap, createWorkspace, deleteWorkspace, getActiveAccount, subscribeToAccountChanges } from '../services/storage.js';
import type { AccountInfo } from '../services/storage.js';

// The workspace list comes from the backend's persisted document
// list cache (per account, in localStorage); it is only re-discovered
// when there is no cache yet or when the user presses Refresh.
@customElement('workspace-selector')
export class WorkspaceSelector extends LitElement {
  override createRenderRoot() {
    return this;
  }


  @state()
  declare workspaceName: string;

  @state()
  declare workspaces: Array<{ key: string; name: string }>;

  @state()
  declare activeAccount: AccountInfo | null;

  private unsubscribeAccounts: (() => void) | null = null;

  constructor() {
    super();
    this.workspaceName = '';
    this.workspaces = [];
    this.activeAccount = null;
  }

  async connectedCallback() {
    super.connectedCallback();
    await initializeYDoc();
    this.activeAccount = getActiveAccount();
    this.unsubscribeAccounts = subscribeToAccountChanges(async (account) => {
      this.activeAccount = account;
      if (account) {
        await this.loadWorkspaces(false, true);
      } else {
        this.workspaces = [];
      }
    });
    if (this.activeAccount) {
      await this.loadWorkspaces(false, true);
    }
  }

  disconnectedCallback(): void {
    this.unsubscribeAccounts?.();
    this.unsubscribeAccounts = null;
    super.disconnectedCallback();
  }

  private async loadWorkspaces(forceRefresh = false, allowStale = false) {
    try {
      const workspacesMap = await getWorkspacesMap({ forceRefresh, allowStale });
      const workspacesList: Array<{ key: string; name: string }> = [];

      workspacesMap.forEach((workspace) => {
        workspacesList.push(workspace);
      });

      this.workspaces = workspacesList;
    } catch (error) {
      console.error('Failed to load workspaces:', error);
      this.workspaces = [];
    }
  }

  private async handleCreate() {
    if (this.workspaceName.trim()) {
      await createWorkspace(this.workspaceName);
      this.workspaceName = '';
      // Local mutation already updated the cached list; no cloud walk.
      await this.loadWorkspaces(false, true);
    }
  }

  private handleLoad(workspaceKey: string) {
    const workspace = this.workspaces.find(w => w.key === workspaceKey);
    if (workspace) {
      this.dispatchEvent(new CustomEvent('select-workspace', {
        detail: workspace.key,
        bubbles: true,
        composed: true,
      }));
    }
  }

  private async handleDelete(workspaceKey: string) {
    if (confirm('Are you sure you want to delete this workspace?')) {
      await deleteWorkspace(workspaceKey);
      await this.loadWorkspaces(false, true);
    }
  }

  private async handleRefresh() {
    await this.loadWorkspaces(true);
  }

  render() {
    return html`
      <div class="content">
        <h1>Stuffer</h1>
        <div class="tool-bar">
          <button @click=${() => this.dispatchEvent(new CustomEvent('navigate', { detail: { screen: 'account-settings' }, bubbles: true, composed: true }))}>Account Settings</button>
        </div>

        ${this.activeAccount ? html`
          <div class="info" style="margin-bottom: 1rem;">
            Account: <strong>${this.activeAccount.name}</strong>
          </div>

          <h2>Create New Workspace</h2>
        <form @submit=${(e: Event) => { e.preventDefault(); this.handleCreate(); }}>
        <div class="tool-bar">  
        <input
            type="text"
            placeholder="Workspace Name"
            .value=${this.workspaceName}
            @input=${(e: Event) => { this.workspaceName = (e.target as HTMLInputElement).value; }}
          />
          <button type="submit">Create Workspace</button>
          </div>
        </form>

        <div class="tool-bar">
          <h2 style="flex: 1;">Existing Workspaces</h2>
          <button @click=${() => this.handleRefresh()} title="Reload workspace list from cloud storage">Refresh</button>
        </div>
        <div class="workspaces-list">
          ${this.workspaces.length > 0 ? html`
            ${this.workspaces.map(workspace => html`
              <div class="card w-sm-full h-6rem">
                <header>
                  <div class="workspace-name">${workspace.name}</div>
                </header>
                
                <div class="tool-bar">
                  <button class="highlight" @click=${() => this.handleLoad(workspace.key)}>Load</button>
                  <button class="danger" @click=${() => this.handleDelete(workspace.key)}>Delete</button>
                </div>
              </div>
            `)}
          ` : html`
            <div class="empty-message">No workspaces yet. Create one above to get started.</div>
          `}
        </div>
        ` : html`
          <div class="empty-message">
            Signed out. Workspaces are scoped per local account —
            open Account Settings to create or switch to an account.
          </div>
        `}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'workspace-selector': WorkspaceSelector;
  }
}
