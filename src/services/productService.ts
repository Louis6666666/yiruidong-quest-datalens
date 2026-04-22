import { ProductModel, CreateProductInput } from '@models/productModel';
import { OverviewModel } from '@models/overviewModel';
import { FunnelModel } from '@models/funnelModel';
import { RevenueModel } from '@models/revenueModel';
import { AddonContentModel } from '@models/addonContentModel';
import { EngagementModel } from '@models/engagementModel';

export const ProductService = {
  listProducts() {
    return ProductModel.findAll();
  },

  getProduct(id: string) {
    return ProductModel.findById(id);
  },

  upsertProduct(input: CreateProductInput) {
    return ProductModel.upsert(input);
  },

  getProductWithPanels(id: string) {
    const product = ProductModel.findById(id);
    if (!product) return null;
    return {
      ...product,
      overview: OverviewModel.find(id, 1),
      funnel: FunnelModel.find(id, 1),
      revenue: RevenueModel.find(id, 1),
      addonContent: AddonContentModel.find(id, 1),
      engagement: EngagementModel.find(id, 1),
    };
  },
};
