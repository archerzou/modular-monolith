import { useState } from 'react';
import { Plus } from 'lucide-react';
import { api } from './api';
import {
  ActionForm,
  Badge,
  Empty,
  field,
  Filter,
  matches,
  Modal,
  money,
  ProductMark,
  SearchBox,
  Title,
  type ScreenProps
} from './ui';

export default function Catalog({ data, token, can, done }: ScreenProps) {
  const [active, setActive] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const selected = data.products.find((p) => p.id === active);
  const rows = data.products.filter(
    (p) => matches(query, p.name, p.sku, p.categoryName) && (!status || p.status === status)
  );
  const finish = (message: string) => {
    setActive('');
    done(message);
  };
  return (
    <>
      <Title
        title="Product catalog"
        description="Manage product specifications, pricing and publication."
      >
        {can('catalog:modify') && (
          <div className="buttons">
            <button className="secondary" onClick={() => setActive('category')}>
              New category
            </button>
            <button className="primary" onClick={() => setActive('new')}>
              <Plus size={16} />
              Product
            </button>
          </div>
        )}
      </Title>
      <section className="panel">
        <div className="toolbar">
          <SearchBox value={query} change={setQuery} label="Search the catalog" />
          <Filter
            label="All statuses"
            value={status}
            change={setStatus}
            options={['Active', 'Draft', 'Discontinued']}
          />
        </div>
        {rows.length ? (
          <div className="scroll-table">
            <table>
              <thead>
                <tr>
                  <th>Product / SKU</th>
                  <th>Category</th>
                  <th className="numeric">Unit price</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <button className="product-cell" onClick={() => setActive(p.id)}>
                        <ProductMark sku={p.sku} />
                        <span>
                          <strong>{p.name}</strong>
                          <small className="mono">{p.sku}</small>
                        </span>
                      </button>
                    </td>
                    <td>{p.categoryName}</td>
                    <td className="numeric">{money(p.unitPrice, p.currency)}</td>
                    <td>
                      <Badge status={p.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>No products match this view.</Empty>
        )}
      </section>
      {active === 'category' && (
        <Modal title="New category" close={() => setActive('')}>
          <ActionForm
            done={finish}
            submit="Create category"
            save={async (f) => {
              await api.createCategory(
                {
                  name: field(f, 'name'),
                  slug: field(f, 'slug'),
                  description: field(f, 'description')
                },
                token
              );
              return 'Category created.';
            }}
          >
            <label>
              Category name
              <input name="name" required />
            </label>
            <label>
              Slug
              <input
                name="slug"
                required
                pattern="[a-z0-9]+(-[a-z0-9]+)*"
                placeholder="industrial-edge"
              />
            </label>
            <label>
              Description
              <input name="description" required />
            </label>
          </ActionForm>
        </Modal>
      )}
      {active === 'new' && (
        <Modal title="New product" close={() => setActive('')}>
          <ActionForm
            done={finish}
            submit="Create product"
            save={async (f) => {
              await api.createProduct(
                {
                  name: field(f, 'name'),
                  sku: field(f, 'sku'),
                  categoryId: field(f, 'categoryId'),
                  description: field(f, 'description'),
                  unitPrice: Number(f.get('price')),
                  currency: 'USD',
                  weightGrams: Number(f.get('weight')),
                  publishImmediately: f.has('publish')
                },
                token
              );
              return 'Product created.';
            }}
          >
            <label>
              Product name
              <input name="name" required />
            </label>
            <div className="form-pair">
              <label>
                SKU
                <input name="sku" required />
              </label>
              <label>
                Category
                <select name="categoryId" required>
                  {data.categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label>
              Description
              <textarea name="description" required />
            </label>
            <div className="form-pair">
              <label>
                Unit price (USD)
                <input name="price" type="number" step="0.01" min="0.01" required />
              </label>
              <label>
                Weight (g)
                <input name="weight" type="number" min="1" required />
              </label>
            </div>
            <small>
              Publishing adds the product to Inventory with no stock. The warehouse sets its opening count and reorder
              point there.
            </small>
            <label className="check">
              <input name="publish" type="checkbox" />
              Publish immediately
            </label>
          </ActionForm>
        </Modal>
      )}
      {selected && (
        <Modal title={selected.name} close={() => setActive('')}>
          <div className="detail">
            <div className="record-id">
              {selected.sku}
              <Badge status={selected.status} />
            </div>
            <p>{selected.description}</p>
            <dl className="facts">
              <div>
                <dt>Unit price</dt>
                <dd>{money(selected.unitPrice, selected.currency)}</dd>
              </div>
              <div>
                <dt>Weight</dt>
                <dd>{selected.weightGrams} g</dd>
              </div>
            </dl>
            {can('catalog:modify') && selected.status !== 'Discontinued' && (
              <>
                <ActionForm
                  submit="Update price"
                  done={finish}
                  save={async (f) => {
                    await api.updateProductPrice(selected.id, Number(f.get('price')), token);
                    return 'Price updated.';
                  }}
                >
                  <label>
                    New unit price ({selected.currency})
                    <input name="price" type="number" min="0.01" step="0.01" required />
                  </label>
                </ActionForm>
                {selected.status === 'Draft' && (
                  <ActionForm
                    submit="Publish product"
                    done={finish}
                    save={async () => {
                      await api.publishProduct(selected.id, token);
                      return 'Product published.';
                    }}
                  />
                )}
                <details>
                  <summary>Discontinue product</summary>
                  <ActionForm
                    danger
                    submit="Confirm discontinuation"
                    done={finish}
                    save={async () => {
                      await api.discontinueProduct(selected.id, token);
                      return 'Product discontinued.';
                    }}
                  >
                    <p>New customer and supplier orders will no longer accept this product.</p>
                  </ActionForm>
                </details>
              </>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
