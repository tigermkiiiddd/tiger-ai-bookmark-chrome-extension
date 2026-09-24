/**
 * 分类管理服务
 * 提供分类的增删改查和业务逻辑
 */

import { categoryStorage } from '../core/storage/categories';
import { bookmarkStorage } from '../core/storage/bookmarks';
import type { Category, CreateCategoryData } from '../types';
import { DEFAULT_CATEGORIES } from '../constants';
import { getDescendants, getCategoryPath } from '../utils/categoryTreeBuilder';

export class CategoryService {
  async getAllCategories(): Promise<Category[]> {
    return await categoryStorage.getAll();
  }

  async getCategoryById(id: string): Promise<Category | null> {
    return await categoryStorage.getById(id);
  }

  async getCategoryByName(name: string): Promise<Category | null> {
    return await categoryStorage.getByName(name);
  }

  async createCategory(data: CreateCategoryData): Promise<Category> {
    return await categoryStorage.create(data);
  }

  async updateCategory(id: string, updates: Partial<Omit<Category, 'id' | 'createdAt'>>): Promise<Category> {
    return await categoryStorage.update(id, updates);
  }

  async deleteCategory(id: string): Promise<void> {
    const bookmarks = await bookmarkStorage.getBookmarks();
    const descendants = getDescendants(id, await categoryStorage.getAll());
    const idsToDelete = new Set([id, ...descendants.map(d => d.id)]);

    const bookmarksToUpdate = bookmarks
      .filter(b => b.categoryId && idsToDelete.has(b.categoryId))
      .map(b => ({ ...b, categoryId: undefined, updatedAt: Date.now() }));

    if (bookmarksToUpdate.length > 0) {
      await bookmarkStorage.saveBatch(bookmarksToUpdate as any);
    }

    // 同时删除子分类
    for (const d of descendants) {
      await categoryStorage.delete(d.id);
    }
    await categoryStorage.delete(id);
  }

  async initializeDefaultCategories(): Promise<void> {
    const existingCategories = await categoryStorage.getAll();
    if (existingCategories.length > 0) return;

    const categories: Category[] = DEFAULT_CATEGORIES.map(cat => ({
      id: `category_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      name: cat.name,
      color: cat.color,
      icon: cat.icon,
      parentId: null,
      createdAt: Date.now(),
    }));

    await categoryStorage.saveBatch(categories);
  }

  async searchCategories(query: string): Promise<Category[]> {
    const categories = await categoryStorage.getAll();
    const searchTerm = query.toLowerCase();
    return categories.filter(category =>
      category.name.toLowerCase().includes(searchTerm)
    );
  }

  async mergeCategories(sourceId: string, targetId: string): Promise<void> {
    const bookmarks = await bookmarkStorage.getBookmarks();
    const bookmarksToUpdate = bookmarks
      .filter(b => b.categoryId === sourceId)
      .map(b => ({ ...b, categoryId: targetId, updatedAt: Date.now() }));

    if (bookmarksToUpdate.length > 0) {
      await bookmarkStorage.saveBatch(bookmarksToUpdate as any);
    }

    await categoryStorage.delete(sourceId);
  }

  async createCategories(categoriesData: CreateCategoryData[]): Promise<Category[]> {
    const categories: Category[] = [];
    for (const data of categoriesData) {
      try {
        const category = await categoryStorage.create(data);
        categories.push(category);
      } catch (error) {
        console.warn(`创建分类 "${data.name}" 失败:`, error);
      }
    }
    return categories;
  }

  /** 按路径逐段查找/创建分类（如 "技术/AI"），最多 4 级，返回叶节点 */
  async ensureCategoryPath(fullPath: string): Promise<Category> {
    const normalizedPath = fullPath
      .split('/')
      .map(p => p.trim())
      .filter(Boolean)
      .slice(0, 4)
      .join('/');

    if (!normalizedPath) {
      throw new Error('分类路径不能为空');
    }

    const categories = await categoryStorage.getAll();
    const pathParts = normalizedPath.split('/');

    let parentId: string | null = null;
    let leafCategory: Category | null = null;

    for (let i = 0; i < pathParts.length; i++) {
      const part = pathParts[i].trim();
      const level = i + 1;

      let category = categories.find(
        (c) => c.name === part && c.parentId === parentId
      );

      if (!category) {
        category = {
          id: `category_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
          name: part,
          icon: this.getDefaultCategoryIcon(part, level),
          color: this.getDefaultCategoryColor(part, level),
          parentId,
          createdAt: Date.now(),
        };
        categories.push(category);
      }

      leafCategory = category;
      parentId = category.id;
    }

    await categoryStorage.saveBatch(categories);

    if (!leafCategory) {
      throw new Error(`无法创建分类路径: ${normalizedPath}`);
    }

    return leafCategory;
  }

  private getDefaultCategoryIcon(name: string, level: number): string {
    const iconMap: Record<string, string> = {
      技术: '💻',
      商业: '💼',
      教育: '📚',
      娱乐: '🎮',
      生活: '🏠',
      新闻: '📰',
      工具: '🔧',
      文档: '📄',
      前端开发: '🎨',
      后端技术: '⚙️',
      移动开发: '📱',
      数据科学: '📊',
      人工智能: '🤖',
      云计算: '☁️',
      'React框架': '⚛️',
      'Vue框架': '💚',
      'Node.js': '🟢',
    };

    return (
      iconMap[name] || (level === 1 ? '📁' : level === 2 ? '📂' : '📄')
    );
  }

  private getDefaultCategoryColor(name: string, level: number): string {
    const colorMap: Record<string, string> = {
      技术: '#3b82f6',
      商业: '#10b981',
      教育: '#f59e0b',
      娱乐: '#ef4444',
      生活: '#8b5cf6',
      新闻: '#06b6d4',
      工具: '#6b7280',
      文档: '#84cc16',
      前端开发: '#ec4899',
      后端技术: '#f97316',
      移动开发: '#14b8a6',
      数据科学: '#8b5cf6',
      人工智能: '#f59e0b',
      云计算: '#06b6d4',
      'React框架': '#3b82f6',
      'Vue框架': '#10b981',
      'Node.js': '#84cc16',
    };

    return (
      colorMap[name] ||
      (level === 1 ? '#6b7280' : level === 2 ? '#9ca3af' : '#d1d5db')
    );
  }
}

export const categoryService = new CategoryService();
