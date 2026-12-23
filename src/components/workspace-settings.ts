import { LitElement, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import {
  getWorkspaceSyncedMetadata,
  getDocumentContainer,
  exportWorkspaceState,
  importWorkspaceState,
  downloadWorkspaceFile,
  createCategory,
  deleteCategory,
  getCategories,
  getDefaultCategory,
  setDefaultCategory,
  getID12Disambiguator,
  setID12Disambiguator,
} from "../services/storage.js";
import type { DocumentContainer } from "../barrel-yjs-backend/index.js";
import { isValidID12Disambiguator } from "../utils/id12.js";

@customElement("workspace-settings")
export class WorkspaceSettings extends LitElement {
  override createRenderRoot() {
    return this;
  }

  @property()
  declare workspaceKey: string;

  @state()
  declare workspaceName: string;

  @state()
  declare error: string | null;

  @state()
  declare importSuccess: string | null;

  @state()
  declare categories: Array<{ id: string; name: string }>;

  @state()
  declare newCategoryName: string;

  @state()
  declare showCategoryForm: boolean;

  @state()
  declare defaultCategory: string;

  @state()
  declare id12Disambiguator: string;

  @state()
  declare id12Saved: boolean;

  @state()
  declare docContainer: DocumentContainer | null;

  constructor() {
    super();
    this.workspaceKey = "";
    this.workspaceName = "";
    this.error = null;
    this.importSuccess = null;
    this.categories = [];
    this.newCategoryName = "";
    this.showCategoryForm = false;
    this.defaultCategory = "all";
    this.id12Disambiguator = "";
    this.id12Saved = false;
    this.docContainer = null;
  }

  async connectedCallback() {
    super.connectedCallback();
    await this.loadWorkspaceData();
    await this.loadCategories();
    await this.loadDefaultCategory();
    await this.loadID12Disambiguator();
    if (this.workspaceKey) {
      try {
        this.docContainer = await getDocumentContainer(this.workspaceKey);
      } catch (error) {
        console.error("Failed to open document container:", error);
        this.error = "Failed to load document settings";
      }
    }
  }


  private async loadWorkspaceData() {
    if (!this.workspaceKey) return;

    try {
      const workspace = await getWorkspaceSyncedMetadata(this.workspaceKey);
      if (workspace) {
        this.workspaceName = (workspace as any).get("name") as string;
      }
    } catch (error) {
      console.error("Failed to load workspace data:", error);
      this.error = "Failed to load workspace data";
    }
  }

  private async loadCategories() {
    if (!this.workspaceKey) return;

    try {
      this.categories = await getCategories(this.workspaceKey);
    } catch (error) {
      console.error("Failed to load categories:", error);
      this.categories = [];
    }
  }

  private async loadDefaultCategory() {
    if (!this.workspaceKey) return;

    try {
      this.defaultCategory = await getDefaultCategory(this.workspaceKey);
    } catch (error) {
      console.error("Failed to load default category:", error);
      this.defaultCategory = "all";
    }
  }

  private async loadID12Disambiguator() {
    if (!this.workspaceKey) return;

    try {
      this.id12Disambiguator = await getID12Disambiguator(this.workspaceKey);
    } catch (error) {
      console.error("Failed to load ID12 Disambiguator:", error);
    }
  }

  private handleID12Input(value: string) {
    this.id12Disambiguator = value
      .toUpperCase()
      .replace(/[^A-Z]/g, "")
      .slice(0, 3);
    this.id12Saved = false;
  }

  private async handleSaveID12Disambiguator() {
    const code = this.id12Disambiguator.trim().toUpperCase();
    if (!isValidID12Disambiguator(code)) {
      this.error = "ID12 Disambiguator must be exactly 3 uppercase letters";
      return;
    }

    try {
      await setID12Disambiguator(this.workspaceKey, code);
      this.id12Disambiguator = code;
      this.error = null;
      this.id12Saved = true;
      setTimeout(() => {
        this.id12Saved = false;
      }, 2000);
    } catch (error) {
      console.error("Failed to save ID12 Disambiguator:", error);
      this.error = "Failed to save ID12 Disambiguator";
    }
  }

  private async handleCreateCategory() {
    const name = this.newCategoryName.trim();
    if (!name) {
      this.error = "Category name cannot be empty";
      return;
    }

    try {
      await createCategory(this.workspaceKey, name);
      this.newCategoryName = "";
      this.showCategoryForm = false;
      await this.loadCategories();
    } catch (error) {
      console.error("Failed to create category:", error);
      this.error = "Failed to create category";
    }
  }

  private async handleDeleteCategory(categoryId: string) {
    if (!confirm("Delete this category?")) return;

    try {
      await deleteCategory(this.workspaceKey, categoryId);
      await this.loadCategories();
      // Reset default category if it was deleted
      if (this.defaultCategory === categoryId) {
        this.defaultCategory = "all";
        await setDefaultCategory(this.workspaceKey, "all");
      }
    } catch (error) {
      console.error("Failed to delete category:", error);
      this.error = "Failed to delete category";
    }
  }

  private async handleDefaultCategoryChange(categoryId: string) {
    try {
      this.defaultCategory = categoryId;
      await setDefaultCategory(this.workspaceKey, categoryId);
    } catch (error) {
      console.error("Failed to set default category:", error);
      this.error = "Failed to set default category";
    }
  }

  private goBack() {
    this.dispatchEvent(
      new CustomEvent("navigate", {
        detail: { screen: "workspace-browser" },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private async handleExport() {
    if (!this.workspaceKey) {
      this.error = "Workspace key not available";
      return;
    }

    try {
      const state = await exportWorkspaceState(this.workspaceKey);
      downloadWorkspaceFile(this.workspaceKey, state);
      this.importSuccess = "Workspace exported successfully";
      setTimeout(() => {
        this.importSuccess = null;
      }, 3000);
    } catch (error) {
      console.error("Failed to export workspace:", error);
      this.error = `Export failed: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  }

  private async handleImportFile(e: Event) {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];

    if (!file) return;

    if (!this.workspaceKey) {
      this.error = "Workspace key not available";
      return;
    }

    const reader = new FileReader();
    reader.onload = async (event) => {
      try {
        const arrayBuffer = event.target?.result as ArrayBuffer;
        const uint8Array = new Uint8Array(arrayBuffer);
        await importWorkspaceState(this.workspaceKey, uint8Array);
        this.importSuccess = "Workspace imported and merged successfully";
        setTimeout(() => {
          this.importSuccess = null;
        }, 3000);
        // Reset file input
        input.value = "";
      } catch (error) {
        console.error("Failed to import workspace:", error);
        this.error = `Import failed: ${
          error instanceof Error ? error.message : String(error)
        }`;
        input.value = "";
      }
    };

    reader.onerror = () => {
      this.error = "Failed to read file";
      input.value = "";
    };

    reader.readAsArrayBuffer(file);
  }

  render() {
    return html`
      <div class="header">
        <h2>Settings</h2>
        <button class="back-button" @click=${() => this.goBack()}>Back</button>
      </div>

      <div class="content">
        ${this.error ? html` <div class="warning">${this.error}</div> ` : ""}

        <div class="section">
          <h3>Workspace Information</h3>
          <div class="form-group">
            <label>Workspace Name</label>
            <input
              type="text"
              class="readonly"
              .value=${this.workspaceName}
              readonly
            />
          </div>
        </div>

        <div class="section">
          <h3>ID12 Disambiguator</h3>
          <div class="form-group">
            <label>ID12 Disambiguator (3 uppercase letters)</label>
            <div style="display: flex; gap: 0.5rem;">
              <input
                type="text"
                maxlength="3"
                .value=${this.id12Disambiguator}
                @input=${(e: Event) =>
                  this.handleID12Input((e.target as HTMLInputElement).value)}
                style="flex: 1; text-transform: uppercase; font-family: monospace; letter-spacing: 0.2em;"
              />
              <button
                @click=${() => this.handleSaveID12Disambiguator()}
                style="white-space: nowrap;"
              >
                Save
              </button>
            </div>
            <div class="info">
              Randomized by default; random codes never use the letters I, O or
              V. It forms the middle part of ID12 label codes, e.g.
              <span style="font-family: monospace;"
                >1234${this.id12Disambiguator || "ABC"}-0001</span
              >.
            </div>
            ${this.id12Saved
              ? html`<div class="info" style="color: #155724;">Saved</div>`
              : ""}
          </div>
        </div>

        ${this.docContainer
          ? html`
              <barrel-document-settings
                .container=${this.docContainer}
              ></barrel-document-settings>
            `
          : html`<div class="info">Loading document settings...</div>`}

        <div class="section">
          <h3>Categories</h3>
          ${this.categories.length > 0
            ? html`
                <div style="margin-bottom: 1rem;">
                  <div style="margin-bottom: 1rem;">
                    <label>Default Category for Workspace Browser</label>
                    <select
                      .value=${this.defaultCategory}
                      @change=${(e: Event) =>
                        this.handleDefaultCategoryChange(
                          (e.target as HTMLSelectElement).value,
                        )}
                      style="width: 100%; padding: 0.5rem; border-radius: 4px; border: 1px solid #ddd;"
                    >
                      <option value="all">All Items</option>
                      ${this.categories.map(
                        (cat) => html`
                          <option value="${cat.id}">${cat.name}</option>
                        `,
                      )}
                    </select>
                  </div>

                  ${this.categories.map(
                    (cat) => html`
                      <div
                        style="display: flex; justify-content: space-between; align-items: center; padding: 0.5rem; background: #f5f5f5; border-radius: 4px; margin-bottom: 0.5rem;"
                      >
                        <span>${cat.name}</span>
                        <button
                          class="danger"
                          @click=${() => this.handleDeleteCategory(cat.id)}
                          style="padding: 4px 8px; font-size: 0.9rem;"
                        >
                          Delete
                        </button>
                      </div>
                    `,
                  )}
                </div>
              `
            : html`
                <div
                  style="padding: 0.75rem; background: #f9f9f9; border-radius: 4px; margin-bottom: 1rem; color: #666;"
                >
                  No categories yet
                </div>
              `}
          ${this.showCategoryForm
            ? html`
                <div class="stacked-form">
                  <label
                    >Category Name
                    <input
                      type="text"
                      .value=${this.newCategoryName}
                      @input=${(e: Event) => {
                        this.newCategoryName = (
                          e.target as HTMLInputElement
                        ).value;
                      }}
                      placeholder="Enter category name"
                    />
                  </label>
                  <div class="tool-bar">
                    <button @click=${() => this.handleCreateCategory()}>
                      Create
                    </button>
                    <button
                      class="danger"
                      @click=${() => (this.showCategoryForm = false)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              `
            : html`
                <button
                  @click=${() => (this.showCategoryForm = true)}
                  style="width: 100%;"
                >
                  Add Category
                </button>
              `}
        </div>

        <div class="section">
          <h3>Backup & Restore</h3>
          ${this.importSuccess
            ? html`
                <div
                  style="padding: 0.75rem; background-color: #d4edda; color: #155724; border: 1px solid #c3e6cb; border-radius: 4px; font-size: 0.9rem; margin-bottom: 1rem;"
                >
                  ${this.importSuccess}
                </div>
              `
            : ""}

          <div class="form-group">
            <label>Export Workspace</label>
            <button @click=${() => this.handleExport()} style="width: 100%;">
              Download .invupd File
            </button>
            <div class="info">Export entire workspace state to file</div>
          </div>

          <div class="form-group">
            <label>Import Workspace</label>
            <input
              type="file"
              accept=".invupd"
              @change=${(e: Event) => this.handleImportFile(e)}
            />
            <div class="warning">Importing will merge with existing data</div>
          </div>
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "workspace-settings": WorkspaceSettings;
  }
}
