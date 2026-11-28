import React, { useState } from "react";
import { PlusIcon, ChevronRightIcon, SortIcon, TextWithArrows, TokenBadge } from "./Icons";
import { AgentItem } from "../types";

interface AgentGridProps {
  loading?: boolean;
  agents: AgentItem[];
  communityAgents: AgentItem[];
  selectedAgent: AgentItem | null;
  onSelectAgent: (agent: AgentItem) => void;
  onBuildYourOwnClick: () => void;
}

export function AgentGrid({
  loading = false,
  agents,
  communityAgents,
  selectedAgent,
  onSelectAgent,
  onBuildYourOwnClick,
}: AgentGridProps) {
  const [activeCategory, setActiveCategory] = useState<"treasol" | "community">("treasol");
  const [sortOrder, setSortOrder] = useState<"return" | "name">("name");

  const currentList = activeCategory === "community" ? communityAgents : agents;
  const sortedList = [...currentList].sort((a, b) => {
    if (sortOrder === "return") {
      return b.returnPercent - a.returnPercent;
    }
    return a.title.localeCompare(b.title);
  });

  return (
    <div className="agent-grid-container">
      {/* Top 2-Column Agent Cards */}
      {loading && agents.length === 0 ? (
        <div className="agent-cards-grid" aria-hidden="true">
          {Array.from({ length: 4 }).map((_, idx) => (
            <div key={`card-skel-${idx}`} className="agent-card">
              <div className="agent-card-token-icons">
                <span className="sk-skeleton sk-skel-circle" style={{ width: 28, height: 28 }} />
                <span className="sk-skeleton sk-skel-circle" style={{ width: 28, height: 28, marginLeft: -6 }} />
              </div>
              <div className="agent-card-info" style={{ gap: 8 }}>
                <span className="sk-skeleton sk-skel-line" style={{ width: "68%", height: 16 }} />
                <span className="sk-skeleton sk-skel-line" style={{ width: "92%", height: 12 }} />
                <span className="sk-skeleton sk-skel-line" style={{ width: "74%", height: 12 }} />
              </div>
            </div>
          ))}
        </div>
      ) : agents.length === 0 ? (
        <div className="sk-panel empty-agents-box">
          <h3>No Active Strategies Deployed</h3>
          <p>
            Describe an automated trading thesis in natural language in the sidebar
            or click &quot;Build your own&quot; below.
          </p>
        </div>
      ) : (
        <div className="agent-cards-grid">
          {agents.slice(0, 4).map((agent) => (
            <div
              key={agent.id}
              className={`agent-card ${agent.theme ? `theme-${agent.theme}` : ""}`}
              onClick={() => onSelectAgent(agent)}
            >
              <div className="agent-card-token-icons">
                {agent.tokens.map((token, idx) => (
                  <div
                    key={idx}
                    className="token-badge-overlap"
                    style={{ zIndex: 10 - idx }}
                  >
                    <TokenBadge symbol={token} />
                  </div>
                ))}
              </div>

              <div className="agent-card-info">
                <h3 className="agent-card-title"><TextWithArrows text={agent.title} /></h3>
                <p className="agent-card-desc"><TextWithArrows text={agent.description} /></p>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Build your own row */}
     

      {/* Inline Browse Agents List (no button click required) */}
      <div className="inline-browse-section">
        <div className="browse-controls-row">
          <div className="browse-tabs-group">
            <button
              className={`browse-tab ${activeCategory === "treasol" ? "active" : ""}`}
              onClick={() => setActiveCategory("treasol")}
            >
              By Treasol
            </button>
            <button
              className={`browse-tab ${activeCategory === "community" ? "active" : ""}`}
              onClick={() => setActiveCategory("community")}
            >
              By Community
            </button>
          </div>

          <button
            className="browse-sort-btn"
            onClick={() => setSortOrder(sortOrder === "return" ? "name" : "return")}
            title="Toggle sort order"
          >
            <SortIcon size={14} />
            <span>{sortOrder === "return" ? "Return" : "Name"} ▾</span>
          </button>
        </div>

        <div className="browse-list-col">
          {loading && sortedList.length === 0
            ? Array.from({ length: 4 }).map((_, idx) => (
                <div key={`row-skel-${idx}`} className="browse-agent-row" aria-hidden="true">
                  <div className="browse-row-icon">
                    <span className="sk-skeleton sk-skel-circle" style={{ width: 32, height: 32 }} />
                  </div>
                  <div className="browse-row-info" style={{ gap: 6 }}>
                    <span className="sk-skeleton sk-skel-line" style={{ width: idx % 2 === 0 ? "42%" : "52%", height: 14 }} />
                    <span className="sk-skeleton sk-skel-line" style={{ width: "78%", height: 12 }} />
                  </div>
                </div>
              ))
            : sortedList.map((agent) => {
            const isSelected = selectedAgent?.id === agent.id;
            return (
              <div
                key={agent.id}
                className={`browse-agent-row ${isSelected ? "selected" : ""}`}
                onClick={() => onSelectAgent(agent)}
              >
                <div className="browse-row-icon">
                  <div className="browse-row-token-wrap">
                    <TokenBadge symbol={agent.tokens[0] || "sol"} />
                  </div>
                </div>

                <div className="browse-row-info">
                  <div className="browse-row-title"><TextWithArrows text={agent.title} /></div>
                  <div className="browse-row-desc"><TextWithArrows text={agent.description} /></div>
                </div>

                <ChevronRightIcon size={15} />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
