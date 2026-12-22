import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

/**
 * Tests the real addToCart / getMenu tools (name resolution, quantities,
 * add-ons, ambiguity, permissions) with the database models and the cart
 * service mocked. The cart service's own business rules are not re-tested here.
 */

interface FakeProduct {
  _id: Types.ObjectId;
  name?: string;
  price?: number;
  categories: Types.ObjectId[];
  allowedExtras: Types.ObjectId[];
}
interface FakeIngredient {
  _id: Types.ObjectId;
  name: string;
  status: string;
}

const db = vi.hoisted(() => ({
  products: [] as FakeProduct[],
  ingredients: [] as FakeIngredient[],
  productFilters: [] as unknown[],
  ignoreNameFilter: false,
  addItem: vi.fn(),
}));

/** Minimal chainable, awaitable stand-in for a Mongoose query. */
function query<T>(result: T) {
  const q = {
    select: () => q,
    sort: () => q,
    limit: () => q,
    then: (resolve: (value: T) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(result).then(resolve, reject),
  };
  return q;
}

vi.mock('../src/models/product.model', () => ({
  Product: {
    find: (filter: unknown) => {
      db.productFilters.push(filter);
      // Mimic the `name: { $type: 'string', $ne: '' }` part of the filter only when it is sent.
      const requiresName =
        !db.ignoreNameFilter && Boolean((filter as { name?: unknown } | undefined)?.name);
      return query(
        db.products.filter((p) => !requiresName || (typeof p.name === 'string' && p.name !== ''))
      );
    },
  },
}));

vi.mock('../src/models/ingredient.model', () => ({
  Ingredient: {
    find: (filter: { _id: { $in: unknown[] }; status?: string }) => {
      const ids = new Set(filter._id.$in.map(String));
      return query(
        db.ingredients.filter(
          (i) => ids.has(i._id.toString()) && (!filter.status || i.status === filter.status)
        )
      );
    },
  },
}));

vi.mock('../src/services/cart.service', () => ({
  cartService: { addItem: db.addItem, getCart: vi.fn(), updateItem: vi.fn(), removeItem: vi.fn() },
}));

vi.mock('../src/services/category.service', () => ({
  categoryService: { list: vi.fn().mockResolvedValue([]) },
}));

import { executeTool } from '../src/services/agent/agentTools';
import { ApiError } from '../src/utils/ApiError';
import { UserRole } from '../src/types';

const customer = { userId: '64b0000000000000000000c7', activeRole: UserRole.CUSTOMER };

const blackOlives: FakeIngredient = {
  _id: new Types.ObjectId(),
  name: 'black olives',
  status: 'AVAILABLE',
};
const corn: FakeIngredient = {
  _id: new Types.ObjectId(),
  name: 'corn',
  status: 'TEMPORARILY_UNAVAILABLE',
};

function product(name: string | undefined, extras: FakeIngredient[] = []): FakeProduct {
  return {
    _id: new Types.ObjectId(),
    ...(name === undefined ? {} : { name, price: 40 }),
    categories: [],
    allowedExtras: extras.map((e) => e._id),
  };
}

const margherita = product('Margherita Pizza', [blackOlives, corn]);
const pepperoni = product('Pepperoni Pizza');
const cola = product('Coca Cola');

/** Cart returned by the mocked cartService.addItem (populated like the real one). */
function cartWith(p: FakeProduct, quantity: number) {
  return { items: [{ productId: { _id: p._id, name: p.name }, quantity, selectedExtras: [] }] };
}

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  const err = await promise.then(
    () => {
      throw new Error('expected the tool to fail');
    },
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(ApiError);
  return err as ApiError;
}

beforeEach(() => {
  db.addItem.mockReset();
  db.productFilters.length = 0;
  db.ignoreNameFilter = false;
  // A malformed catalog document without a name, exactly as found in the dev DB.
  db.products = [product(undefined), margherita, pepperoni, cola];
  db.ingredients = [blackOlives, corn];
  db.addItem.mockImplementation((_userId: string, input: { quantity: number }) =>
    Promise.resolve(cartWith(margherita, input.quantity))
  );
});

describe('addToCart tool', () => {
  it('adds the exact menu product for the signed-in user, ignoring nameless products', async () => {
    const result = await executeTool(
      'addToCart',
      { productName: 'Margherita Pizza', quantity: '2' },
      customer
    );

    expect(db.addItem).toHaveBeenCalledWith(customer.userId, {
      productId: margherita._id.toString(),
      quantity: 2,
      selectedExtras: [],
    });
    expect(result).toMatchObject({ added: 'Margherita Pizza', quantity: 2, extras: [] });
    expect(db.productFilters[0]).toMatchObject({
      isDeleted: false,
      isAvailable: true,
      name: { $type: 'string', $ne: '' },
    });
  });

  it('does not crash even if a nameless product slips through the query', async () => {
    // Simulate a store that ignores the name filter.
    db.ignoreNameFilter = true;
    const nameless = product(undefined);
    db.products = [nameless, cola];
    const result = await executeTool('addToCart', { productName: 'coca cola' }, customer);
    expect(result).toMatchObject({ added: 'Coca Cola', quantity: 1 });
  });

  it('matches names case- and whitespace-insensitively and defaults quantity to 1', async () => {
    await executeTool('addToCart', { productName: '  margherita   PIZZA ' }, customer);
    expect(db.addItem).toHaveBeenCalledWith(
      customer.userId,
      expect.objectContaining({ productId: margherita._id.toString(), quantity: 1 })
    );
  });

  it('resolves a unique partial name', async () => {
    await executeTool('addToCart', { productName: 'pepperoni', quantity: 3 }, customer);
    expect(db.addItem).toHaveBeenCalledWith(
      customer.userId,
      expect.objectContaining({ productId: pepperoni._id.toString(), quantity: 3 })
    );
  });

  it('refuses an ambiguous name and tells the model to ask the user', async () => {
    const err = await rejection(executeTool('addToCart', { productName: 'pizza' }, customer));

    expect(err.statusCode).toBe(400);
    expect(err.message).toContain('Margherita Pizza');
    expect(err.message).toContain('Pepperoni Pizza');
    expect(err.message).toMatch(/ask the user/i);
    expect(db.addItem).not.toHaveBeenCalled();
  });

  it('reports a missing product with the available names and does not add anything', async () => {
    const err = await rejection(executeTool('addToCart', { productName: 'Sushi' }, customer));

    expect(err.statusCode).toBe(404);
    expect(err.message).toContain('Coca Cola');
    expect(err.message).not.toContain('undefined');
    expect(err.message).toMatch(/do not add a different product/i);
    expect(db.addItem).not.toHaveBeenCalled();
  });

  it('passes resolved add-on ids to the cart service', async () => {
    const result = await executeTool(
      'addToCart',
      { productName: 'Margherita Pizza', extras: ['Black Olives'] },
      customer
    );

    expect(db.addItem).toHaveBeenCalledWith(
      customer.userId,
      expect.objectContaining({ selectedExtras: [blackOlives._id.toString()] })
    );
    expect(result).toMatchObject({ extras: ['Black Olives'] });
  });

  it('rejects an add-on the product does not allow', async () => {
    const err = await rejection(
      executeTool('addToCart', { productName: 'Margherita Pizza', extras: ['זיתים'] }, customer)
    );
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain('black olives');
    expect(db.addItem).not.toHaveBeenCalled();
  });

  it.each([0, 51, '-1', 'two'])('rejects invalid quantity %s', async (quantity) => {
    const err = await rejection(
      executeTool('addToCart', { productName: 'Coca Cola', quantity }, customer)
    );
    expect(err.statusCode).toBe(400);
    expect(db.addItem).not.toHaveBeenCalled();
  });

  it('requires a product name', async () => {
    const err = await rejection(executeTool('addToCart', { quantity: 2 }, customer));
    expect(err.statusCode).toBe(400);
    expect(db.addItem).not.toHaveBeenCalled();
  });

  it.each([UserRole.KITCHEN, UserRole.DELIVERY, UserRole.ADMIN])(
    'is forbidden for role %s',
    async (role) => {
      const err = await rejection(
        executeTool('addToCart', { productName: 'Coca Cola' }, { ...customer, activeRole: role })
      );
      expect(err.statusCode).toBe(403);
      expect(db.addItem).not.toHaveBeenCalled();
    }
  );

  it('ignores a userId supplied by the model and uses the trusted context', async () => {
    await executeTool(
      'addToCart',
      { productName: 'Coca Cola', userId: '64b0000000000000000000ff' },
      customer
    );
    expect(db.addItem).toHaveBeenCalledWith(customer.userId, expect.anything());
  });
});

describe('getMenu tool', () => {
  it('lists named products with their currently available add-ons', async () => {
    const menu = (await executeTool('getMenu', {}, customer)) as {
      products: { name: string; extras?: string[] }[];
    };

    expect(menu.products.map((p) => p.name)).toEqual([
      'Margherita Pizza',
      'Pepperoni Pizza',
      'Coca Cola',
    ]);
    // corn is TEMPORARILY_UNAVAILABLE, so only black olives is offered.
    expect(menu.products[0].extras).toEqual(['black olives']);
    expect(menu.products[1]).not.toHaveProperty('extras');
  });
});
