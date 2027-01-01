function buildListingQuery({ status, sellerId, category, userType, search } = {}) {
  const query = {};

  if (status && status !== 'all') query.status = status;
  if (sellerId) query.sellerId = sellerId;
  if (category && category !== 'all') query.category = category;
  if (userType && userType !== 'all') query.userType = userType;

  if (search && String(search).trim()) {
    const escapedSearch = String(search).trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    query.$or = [
      { title: { $regex: escapedSearch, $options: 'i' } },
      { sellerName: { $regex: escapedSearch, $options: 'i' } },
      { sellerEmail: { $regex: escapedSearch, $options: 'i' } },
    ];
  }

  return query;
}

module.exports = {
  buildListingQuery,
};
